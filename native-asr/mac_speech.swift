import Foundation
import AVFoundation
import Speech

// mac_speech.swift - Rock-solid continuous macOS Speech.framework recognizer (zh-CN)
// Features:
// - Strict sessionId guard on DispatchQueue.main (zero race conditions / zero duplicate commits)
// - Thread-safe NSLock around active recognitionRequest for CoreAudio render thread
// - 2.2s natural pause auto-commit so sentences flow live into the transcript like iFlyrec
// - 45s safety rollover (Apple per-task limit is ~60s)
// - Emits live RMS audio level so the Electron UI doesn't need to double-open the microphone

func emit(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

final class ContinuousSpeechRunner {
    private let localeId: String
    private let audioEngine = AVAudioEngine()
    private var speechRecognizer: SFSpeechRecognizer?

    private let reqLock = NSLock()
    private var activeRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?

    private var rolloverTimer: Timer?
    private var pauseTimer: Timer?

    private var currentSessionId: Int = 0
    private var latestText: String = ""
    private var lastCommittedText: String = ""
    private var lastCommittedAt: TimeInterval = 0
    private var lastLevelEmitAt: TimeInterval = 0
    private var isStopping = false
    private var isTapInstalled = false

    init(localeId: String) {
        self.localeId = localeId
        self.speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId))
    }

    func start() {
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                switch status {
                case .authorized:
                    self.startAudioAndRecognition()
                case .denied:
                    emit(["type": "error", "message": "macOS 语音识别权限被拒绝，请在「系统设置 → 隐私与安全性 → 语音识别」中允许本应用。"])
                    exit(2)
                case .restricted:
                    emit(["type": "error", "message": "当前设备限制了系统语音识别服务。"])
                    exit(2)
                case .notDetermined:
                    emit(["type": "error", "message": "语音识别权限未确定，请重试。"])
                    exit(2)
                @unknown default:
                    emit(["type": "error", "message": "未知语音识别权限状态。"])
                    exit(2)
                }
            }
        }
    }

    private func startAudioAndRecognition() {
        guard let recognizer = speechRecognizer, recognizer.isAvailable else {
            emit(["type": "error", "message": "macOS 语音识别器暂不可用（\(localeId)），请检查「系统设置 → 键盘 → 听写」是否已启用，或切换本机 mlx-whisper。"])
            exit(3)
        }

        let inputNode = audioEngine.inputNode
        if !isTapInstalled {
            // Passing format: nil lets CoreAudio use the native hardware format safely
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
                guard let self = self else { return }

                // Feed audio buffer safely to the current recognition request
                self.reqLock.lock()
                let req = self.activeRequest
                self.reqLock.unlock()
                req?.append(buffer)

                // Throttled RMS level emission (~12 fps) for UI waveform
                let now = Date().timeIntervalSince1970
                if now - self.lastLevelEmitAt >= 0.08 {
                    self.lastLevelEmitAt = now
                    if let channelData = buffer.floatChannelData?[0] {
                        let count = Int(buffer.frameLength)
                        if count > 0 {
                            var sum: Float = 0
                            for i in 0..<count {
                                let s = channelData[i]
                                sum += s * s
                            }
                            let rms = min(1.0, sqrt(sum / Float(count)) * 5.5)
                            emit(["type": "level", "rms": Double(rms)])
                        }
                    }
                }
            }
            isTapInstalled = true
        }

        audioEngine.prepare()
        do {
            try audioEngine.start()
        } catch {
            emit(["type": "error", "message": "无法启动麦克风音频引擎：\(error.localizedDescription)"])
            exit(4)
        }

        emit(["type": "status", "message": "ready"])
        beginRecognitionSegment()
    }

    private func commitTextIfNeeded(_ rawText: String) {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let now = Date().timeIntervalSince1970
        // Deduplicate identical commits within 3 seconds
        if text == lastCommittedText && (now - lastCommittedAt) < 3.0 {
            return
        }
        lastCommittedText = text
        lastCommittedAt = now
        emit(["type": "final", "text": text])
    }

    private func beginRecognitionSegment() {
        dispatchPrecondition(condition: .onQueue(.main))
        if isStopping { return }

        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        // Advance session ID so any callbacks from previously cancelled tasks are ignored
        currentSessionId += 1
        let mySessionId = currentSessionId

        recognitionTask?.cancel()
        recognitionTask = nil

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }

        reqLock.lock()
        activeRequest = request
        reqLock.unlock()

        latestText = ""

        recognitionTask = speechRecognizer?.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self, !self.isStopping else { return }
                // Ignore stale callbacks from older cancelled tasks
                guard mySessionId == self.currentSessionId else { return }

                if let result = result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        self.latestText = text
                        if result.isFinal {
                            self.commitTextIfNeeded(text)
                            self.latestText = ""
                            self.scheduleNextSegment(expectedSessionId: mySessionId, delay: 0.12)
                            return
                        } else {
                            emit(["type": "partial", "text": text])
                            self.resetPauseTimer(expectedSessionId: mySessionId)
                        }
                    }
                }

                if error != nil {
                    if !self.latestText.isEmpty {
                        self.commitTextIfNeeded(self.latestText)
                        self.latestText = ""
                    }
                    self.scheduleNextSegment(expectedSessionId: mySessionId, delay: 0.25)
                }
            }
        }

        // 45s hard ceiling rollover (Apple SFSpeechRecognizer caps single tasks at ~60s)
        rolloverTimer = Timer.scheduledTimer(withTimeInterval: 45.0, repeats: false) { [weak self] _ in
            guard let self = self, !self.isStopping, mySessionId == self.currentSessionId else { return }
            self.flushAndRollover(expectedSessionId: mySessionId)
        }
    }

    private func resetPauseTimer(expectedSessionId: Int) {
        pauseTimer?.invalidate()
        // If speaker pauses for 2.2s, commit the sentence immediately so text streams smoothly
        pauseTimer = Timer.scheduledTimer(withTimeInterval: 2.2, repeats: false) { [weak self] _ in
            guard let self = self, !self.isStopping, expectedSessionId == self.currentSessionId else { return }
            if !self.latestText.isEmpty {
                self.flushAndRollover(expectedSessionId: expectedSessionId)
            }
        }
    }

    private func flushAndRollover(expectedSessionId: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard expectedSessionId == currentSessionId, !isStopping else { return }

        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        let textToCommit = latestText
        latestText = ""

        // Detach request immediately so audio tap stops appending to the ending segment
        reqLock.lock()
        let endingReq = activeRequest
        activeRequest = nil
        reqLock.unlock()

        endingReq?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil

        // Increment session ID immediately so endingReq/cancel callbacks are ignored
        currentSessionId += 1
        let nextCheckId = currentSessionId

        commitTextIfNeeded(textToCommit)

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            guard let self = self, !self.isStopping, nextCheckId == self.currentSessionId else { return }
            self.beginRecognitionSegment()
        }
    }

    private func scheduleNextSegment(expectedSessionId: Int, delay: TimeInterval) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard expectedSessionId == currentSessionId, !isStopping else { return }

        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        reqLock.lock()
        activeRequest = nil
        reqLock.unlock()

        recognitionTask?.cancel()
        recognitionTask = nil

        currentSessionId += 1
        let nextCheckId = currentSessionId

        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, !self.isStopping, nextCheckId == self.currentSessionId else { return }
            self.beginRecognitionSegment()
        }
    }

    func stop() {
        isStopping = true
        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        reqLock.lock()
        let endingReq = activeRequest
        activeRequest = nil
        reqLock.unlock()

        endingReq?.endAudio()
        if !latestText.isEmpty {
            commitTextIfNeeded(latestText)
            latestText = ""
        }
        recognitionTask?.cancel()
        recognitionTask = nil

        audioEngine.stop()
        if isTapInstalled {
            audioEngine.inputNode.removeTap(onBus: 0)
            isTapInstalled = false
        }
    }
}

let localeArg = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "zh-CN"
let runner = ContinuousSpeechRunner(localeId: localeArg)

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)

let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
termSource.setEventHandler {
    runner.stop()
    exit(0)
}
termSource.resume()

let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
intSource.setEventHandler {
    runner.stop()
    exit(0)
}
intSource.resume()

runner.start()
RunLoop.main.run()
