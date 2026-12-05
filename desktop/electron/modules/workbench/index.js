import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { app, clipboard, ipcMain } from 'electron'
import { getAdb } from '$electron/configs/which/index.js'
import { extraResolve, getExtraPlatformDirs } from '$electron/process/resources.js'
import { DeviceMessageReader, encodeClipboard, encodeKey, encodeText, encodeTouch, VideoPacketReader } from './protocol.js'
import { createClipboardSync } from './clipboard-sync.js'
import { getVideoOptions } from './video-options.js'

const run = promisify(execFile)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export default {
  name: 'module:workbench',
  apply() {
    const sessions = new Map()
    const owners = new Set()
    let versionPromise
    let clipboardWatcher
    let watcherReady = false
    let lastWatcherAttempt = 0
    const clipboardSync = createClipboardSync({
      readText: () => clipboard.readText(),
      writeText: text => clipboard.writeText(text),
      sendText(ownerId, deviceId, text, sequence) {
        const session = sessions.get(`${ownerId}:${deviceId}`)
        if (!session?.clipboardSync || !session.control?.writable || session.control.connecting || session.closed)
          return false
        session.control.write(encodeClipboard(text, { sequence }))
        return true
      },
      onError(ownerId) {
        const session = [...sessions.values()].find(item => item.owner.id === ownerId && !item.owner.isDestroyed())
        session?.owner.send('workbench:clipboard-error')
      },
    })
    function stopClipboardWatcher() {
      const child = clipboardWatcher
      clipboardWatcher = null
      watcherReady = false
      lastWatcherAttempt = 0
      child?.kill()
    }

    function updateClipboardWatcher() {
      if (!clipboardSync.enabled()) {
        stopClipboardWatcher()
        return
      }
      if (process.platform !== 'darwin' || clipboardWatcher || Date.now() - lastWatcherAttempt < 5000)
        return
      lastWatcherAttempt = Date.now()
      const binary = path.resolve(getExtraPlatformDirs().scrcpy, '../clipboard/clipboard-watch')
      if (!existsSync(binary))
        return
      clipboardSync.resetVersion()
      let buffer = ''
      const child = spawn(binary, [], { stdio: ['ignore', 'pipe', 'ignore'] })
      clipboardWatcher = child
      child.stdout.on('data', (data) => {
        if (clipboardWatcher !== child)
          return
        buffer += String(data)
        const lines = buffer.split('\n')
        buffer = lines.pop()
        if (buffer.length > 128) {
          stopClipboardWatcher()
          return
        }
        for (const line of lines) {
          if (/^\d{1,15}$/.test(line) && Number.isSafeInteger(Number(line))) {
            watcherReady = true
            clipboardSync.poll(Number(line))
          }
        }
      })
      const stopped = () => {
        if (clipboardWatcher === child) {
          clipboardWatcher = null
          watcherReady = false
        }
      }
      child.on('error', stopped)
      child.on('exit', stopped)
    }

    const clipboardTimer = setInterval(() => {
      updateClipboardWatcher()
      if (!watcherReady)
        clipboardSync.poll()
    }, 400)
    clipboardTimer.unref()

    async function adb(deviceId, args) {
      const binary = getAdb()
      if (!binary)
        throw new Error('ADB is unavailable')
      return run(binary, ['-s', deviceId, ...args], { timeout: 12000, maxBuffer: 1024 * 1024 })
    }

    function send(session, data) {
      if (!session.closed && !session.owner.isDestroyed())
        session.owner.send('workbench:event', { deviceId: session.deviceId, sessionId: session.id, requestId: session.requestId, ...data })
    }

    function stop(session, reason = 'Screen session stopped') {
      if (!session || session.closed)
        return
      send(session, { type: 'stopped', message: reason })
      session.closed = true
      clipboardSync.forget(session.owner.id, session.deviceId)
      if (sessions.get(session.key) === session)
        sessions.delete(session.key)
      session.video?.destroy()
      session.control?.destroy()
      session.process?.kill()
      clearTimeout(session.killTimer)
      session.killTimer = setTimeout(() => session.process?.kill('SIGKILL'), 1500)
      session.killTimer.unref()
      if (session.port)
        adb(session.deviceId, ['forward', '--remove', `tcp:${session.port}`]).catch(() => {})
    }

    function stopOwner(ownerId) {
      clipboardSync.remove(ownerId)
      updateClipboardWatcher()
      for (const session of sessions.values()) {
        if (session.owner.id === ownerId)
          stop(session)
      }
    }

    function bindOwner(owner) {
      if (owners.has(owner.id))
        return
      owners.add(owner.id)
      owner.once('destroyed', () => {
        stopOwner(owner.id)
        owners.delete(owner.id)
      })
      owner.on('did-start-navigation', (_, __, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace)
          stopOwner(owner.id)
      })
    }

    function publish(session, packet) {
      if (packet.type === 'size') {
        session.size = { width: packet.width, height: packet.height }
        session.waitKey = true
        session.config = null
        send(session, packet)
        return
      }
      if (packet.config) {
        session.config = packet.data
        session.waitKey = true
        return
      }
      // H.264 delta frames are references, not disposable display frames. Apply
      // TCP backpressure until the renderer finishes decoding an in-flight frame.
      if (session.pending.size >= 4)
        return false
      if (session.waitKey && !packet.key)
        return
      if (packet.key && session.config)
        send(session, { type: 'config', data: session.config })
      session.waitKey = false
      const sequence = ++session.sequence
      session.pending.add(sequence)
      send(session, { ...packet, sequence })
    }

    async function connectVideo(session) {
      for (let attempt = 0; attempt < 40 && !session.closed; attempt++) {
        const socket = net.createConnection({ host: '127.0.0.1', port: session.port })
        const ready = await new Promise((resolve) => {
          const finish = (ok) => {
            socket.removeAllListeners('data')
            socket.removeAllListeners('error')
            socket.removeAllListeners('close')
            socket.setTimeout(0)
            resolve(ok)
          }
          socket.setTimeout(700, () => {
            socket.destroy()
            finish(false)
          })
          socket.once('error', () => finish(false))
          socket.once('close', () => finish(false))
          socket.once('data', (data) => {
            if (data[0] !== 0) {
              socket.destroy()
              finish(false)
              return
            }
            socket.pause()
            if (data.length > 1)
              socket.unshift(data.subarray(1))
            finish(true)
          })
        })
        if (ready)
          return socket
        socket.destroy()
        if (session.process?.exitCode !== null)
          break
        await delay(150)
      }
      throw new Error(session.log || 'Could not start screen streaming')
    }

    async function start(owner, options = {}) {
      const deviceId = String(options.deviceId || '')
      if (!deviceId || deviceId.length > 256 || /[\s\0]/.test(deviceId))
        throw new Error('Invalid device id')
      const key = `${owner.id}:${deviceId}`
      stop(sessions.get(key))
      bindOwner(owner)
      const { maxSize, fps, bitRate } = getVideoOptions(options)
      const scid = randomBytes(4).readUInt32BE() & 0x7FFFFFFF
      const id = scid.toString(16).padStart(8, '0')
      const session = { key, id, deviceId, owner, clipboardSync: options.clipboardSync === true, requestId: String(options.requestId || '').slice(0, 128), pending: new Set(), sequence: 0, waitKey: true, log: '', size: {} }
      sessions.set(key, session)
      try {
        if (!versionPromise) {
          // Always match the bundled server with the bundled client version.
          const binary = path.join(getExtraPlatformDirs().scrcpy, process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy')
          versionPromise = run(binary, ['--version'], { timeout: 5000 }).then(({ stdout }) => {
            const version = stdout.match(/scrcpy\s+(\d+\.\d+(?:\.\d+)?)/)?.[1]
            if (!version || Number(version.split('.')[0]) < 4)
              throw new Error('Workbench requires bundled scrcpy 4.x or later')
            return version
          }).catch((error) => {
            versionPromise = null
            throw error
          })
        }
        const version = await versionPromise
        const remote = `/data/local/tmp/escrcpy-workbench-${id}.jar`
        await adb(deviceId, ['push', extraResolve('common/scrcpy/scrcpy-server'), remote])
        if (session.closed)
          return { sessionId: id }
        const { stdout } = await adb(deviceId, ['forward', 'tcp:0', `localabstract:scrcpy_${id}`])
        session.port = Number(stdout.trim())
        if (!(session.port > 0 && session.port < 65536))
          throw new Error('ADB forwarding failed')
        const args = [
          `CLASSPATH=${remote}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', version,
          `scid=${id}`, 'log_level=warn', 'video=true', 'audio=false', 'control=true',
          `max_size=${maxSize}`, `max_fps=${fps}`, `video_bit_rate=${bitRate}`, 'video_codec=h264',
          'tunnel_forward=true', 'send_device_meta=true', 'send_stream_meta=true',
          'send_frame_meta=true', 'send_dummy_byte=true', 'video_codec_options=i-frame-interval=1',
          'cleanup=true', `clipboard_autosync=${session.clipboardSync}`, 'power_on=true', 'stay_awake=true',
        ]
        if (session.closed)
          return { sessionId: id }
        session.process = spawn(getAdb(), ['-s', deviceId, 'shell', args.join(' ')], { stdio: ['ignore', 'pipe', 'pipe'] })
        const log = (data) => {
          session.log = (session.log + String(data)).slice(-2500)
        }
        session.process.stdout.on('data', log)
        session.process.stderr.on('data', log)
        session.process.on('error', error => send(session, { type: 'error', message: error.message }))
        session.process.on('exit', () => {
          if (!session.closed) {
            send(session, { type: 'error', message: session.log || 'Device stream disconnected' })
            stop(session)
          }
        })
        session.video = await connectVideo(session)
        if (session.closed) {
          session.video.destroy()
          return { sessionId: id }
        }
        session.control = net.createConnection({ host: '127.0.0.1', port: session.port })
        session.control.setNoDelay(true)
        const deviceMessages = new DeviceMessageReader((message) => {
          if (session.closed || !session.clipboardSync)
            return
          if (message.type === 'clipboard')
            clipboardSync.receive(owner.id, deviceId, message.text)
          else if (message.type === 'clipboard-ack')
            clipboardSync.acknowledge(owner.id, deviceId, message.sequence)
        })
        session.control.once('connect', () => {
          if (!session.closed)
            clipboardSync.connected(owner.id, deviceId)
        })
        session.control.on('data', (data) => {
          try {
            deviceMessages.push(data)
          }
          catch {
            // A malformed control message must not corrupt video or expose text.
            send(session, { type: 'error', message: 'Device control stream disconnected' })
            stop(session)
          }
        })
        session.control.on('error', error => send(session, { type: 'error', message: error.message }))
        const reader = new VideoPacketReader(packet => publish(session, packet))
        session.reader = reader
        session.video.on('data', (data) => {
          try {
            if (!reader.push(data))
              session.video.pause()
          }
          catch (error) {
            send(session, { type: 'error', message: error.message })
            stop(session)
          }
        })
        session.video.on('error', error => send(session, { type: 'error', message: error.message }))
        session.video.on('close', () => {
          if (!session.closed) {
            send(session, { type: 'error', message: session.log || 'Device stream disconnected' })
            stop(session)
          }
        })
        session.video.resume()
        return { sessionId: id }
      }
      catch (error) {
        stop(session)
        throw error
      }
      finally {
        if (session.closed && session.port)
          adb(deviceId, ['forward', '--remove', `tcp:${session.port}`]).catch(() => {})
      }
    }

    ipcMain.handle('workbench:start', (event, options) => start(event.sender, options))
    ipcMain.handle('workbench:clipboard-policy', (event, policy) => {
      bindOwner(event.sender)
      clipboardSync.set(event.sender.id, policy)
      updateClipboardWatcher()
      return true
    })
    ipcMain.handle('workbench:stop', (event, deviceId, sessionId) => {
      const session = sessions.get(`${event.sender.id}:${deviceId}`)
      if (sessionId && session?.id === sessionId)
        stop(session)
    })
    ipcMain.on('workbench:ack', (event, deviceId, sessionId, sequence) => {
      const session = sessions.get(`${event.sender.id}:${deviceId}`)
      if (session?.id === sessionId && !session.closed) {
        session.pending.delete(sequence)
        try {
          if (session.reader?.drain())
            session.video?.resume()
        }
        catch (error) {
          send(session, { type: 'error', message: error.message })
          stop(session)
        }
      }
    })
    ipcMain.handle('workbench:input', (event, input) => {
      const targets = [...new Set(Array.isArray(input?.deviceIds) ? input.deviceIds : [])]
      if (!targets.length || targets.length > 64)
        throw new Error('Invalid control targets')
      let packets
      if (input.type === 'text')
        packets = [encodeText(input.text, input.paste === true)]
      else if (input.type === 'key')
        packets = [encodeKey(input.keyCode, 0, input.metaState), encodeKey(input.keyCode, 1, input.metaState)]
      if (!packets && input.type !== 'touch')
        throw new Error('Unsupported control operation')
      let count = 0
      for (const deviceId of targets) {
        const session = sessions.get(`${event.sender.id}:${deviceId}`)
        if (!session?.control || session.closed || !session.size.width)
          continue
        if (input.type === 'touch') {
          session.control.write(encodeTouch(input, session.size))
        }
        else {
          for (const packet of packets)
            session.control.write(packet)
        }
        count++
      }
      return count
    })
    const cleanup = () => {
      clearInterval(clipboardTimer)
      stopClipboardWatcher()
      clipboardSync.close()
      for (const session of sessions.values())
        stop(session)
    }
    app.on('before-quit', cleanup)
    return () => {
      cleanup()
      app.removeListener('before-quit', cleanup)
      for (const channel of ['start', 'stop', 'input', 'clipboard-policy']) ipcMain.removeHandler(`workbench:${channel}`)
      ipcMain.removeAllListeners('workbench:ack')
    }
  },
}
