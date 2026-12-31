import Foundation
import AVFoundation
import Speech

// mac_speech.swift - Continuous macOS Speech.framework recognizer (zh-CN)
// Key design:
// - NEVER cancels/restarts recognitionTask on short 2s pauses (avoids macOS Speech daemon stall).
// - Keeps ONE recognitionTask alive for up to 50s and commits new sentences incrementally by delta.
// - Smoothly finishes & rolls over at 50s with fresh SFSpeechRecognizer + 0.45s gap.
// - Surfaces any Speech status/errors clearly to the UI instead of swallowing them silently.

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
    private var latestFullText: String = ""
    private var committedCharCount: Int = 0
    private var lastCommittedText: String = ""
    private var lastCommittedAt: TimeInterval = 0
    private var lastLevelEmitAt: TimeInterval = 0
    private var consecutiveErrors: Int = 0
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
            emit(["type": "error", "message": "macOS 语音识别器暂不可用（\(localeId)），请检查「系统设置 → 键盘 → 听写」或切换 M5 本机 Whisper。"])
            exit(3)
        }

        let inputNode = audioEngine.inputNode
        if !isTapInstalled {
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
                guard let self = self else { return }

                self.reqLock.lock()
                let req = self.activeRequest
                self.reqLock.unlock()
                req?.append(buffer)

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
                            let rms = min(1.0, sqrt(sum / Float(count)) * 8.0)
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

    private func extractUncommittedDelta(from fullText: String) -> String {
        if fullText.isEmpty { return "" }
        if fullText.count < committedCharCount {
            // macOS internally started a fresh utterance
            committedCharCount = 0
        }
        let safeOffset = min(committedCharCount, fullText.count)
        let startIdx = fullText.index(fullText.startIndex, offsetBy: safeOffset)
        let rawDelta = String(fullText[startIdx...])
        return rawDelta.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "，,、")))
    }

    private func commitDeltaIfAny() {
        let delta = extractUncommittedDelta(from: latestFullText)
        guard !delta.isEmpty else { return }
        committedCharCount = latestFullText.count

        let now = Date().timeIntervalSince1970
        if delta == lastCommittedText && (now - lastCommittedAt) < 3.0 {
            return
        }
        lastCommittedText = delta
        lastCommittedAt = now
        emit(["type": "final", "text": delta])
    }

    private func beginRecognitionSegment() {
        dispatchPrecondition(condition: .onQueue(.main))
        if isStopping { return }

        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        currentSessionId += 1
        let mySessionId = currentSessionId

        // Fresh recognizer instance avoids stale XPC state across 50s rollovers
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId))
        speechRecognizer = recognizer
        guard let recognizer = recognizer, recognizer.isAvailable else {
            emit(["type": "status", "message": "语音识别服务暂忙，1 秒后自动重连…"])
            scheduleRollover(expectedSessionId: mySessionId, delay: 1.0)
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }
        // Prefer on-device on Apple Silicon if available (no 60s server throttling)
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
        }

        latestFullText = ""
        committedCharCount = 0

        reqLock.lock()
        activeRequest = request
        reqLock.unlock()

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self, !self.isStopping else { return }
                guard mySessionId == self.currentSessionId else { return }

                if let result = result {
                    self.consecutiveErrors = 0
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        if text.count < self.committedCharCount {
                            self.committedCharCount = 0
                        }
                        self.latestFullText = text
                        let liveDelta = self.extractUncommittedDelta(from: text)

                        if result.isFinal {
                            self.commitDeltaIfAny()
                            self.latestFullText = ""
                            self.committedCharCount = 0
                            self.scheduleRollover(expectedSessionId: mySessionId, delay: 0.45)
                            return
                        } else if !liveDelta.isEmpty {
                            emit(["type": "partial", "text": liveDelta])
                            // Commit sentence incrementally after 2.0s pause WITHOUT restarting the task!
                            self.resetPauseTimer(expectedSessionId: mySessionId)
                        }
                    }
                }

                if let error = error {
                    let nsErr = error as NSError
                    self.commitDeltaIfAny()
                    self.latestFullText = ""
                    self.committedCharCount = 0
                    self.consecutiveErrors += 1

                    // Code 1110 = "No speech detected" (normal during silence)
                    if nsErr.code != 1110 {
                        emit(["type": "status", "message": "语音分段续连中 (code \(nsErr.code))…"])
                    }
                    let backoff = min(3.0, 0.45 * Double(self.consecutiveErrors))
                    self.scheduleRollover(expectedSessionId: mySessionId, delay: backoff)
                }
            }
        }

        // Only roll over every 50 seconds (not on every sentence!)
        rolloverTimer = Timer.scheduledTimer(withTimeInterval: 50.0, repeats: false) { [weak self] _ in
            guard let self = self, !self.isStopping, mySessionId == self.currentSessionId else { return }
            self.commitDeltaIfAny()
            self.scheduleRollover(expectedSessionId: mySessionId, delay: 0.45)
        }
    }

    private func resetPauseTimer(expectedSessionId: Int) {
        pauseTimer?.invalidate()
        pauseTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: false) { [weak self] _ in
            guard let self = self, !self.isStopping, expectedSessionId == self.currentSessionId else { return }
            // Commit current sentence cleanly while keeping the SAME recognitionTask alive!
            self.commitDeltaIfAny()
        }
    }

    private func scheduleRollover(expectedSessionId: Int, delay: TimeInterval) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard expectedSessionId == currentSessionId, !isStopping else { return }

        rolloverTimer?.invalidate()
        pauseTimer?.invalidate()

        reqLock.lock()
        let endingReq = activeRequest
        activeRequest = nil
        reqLock.unlock()

        endingReq?.endAudio()
        // Use finish() rather than cancel() so macOS Speech daemon closes cleanly
        recognitionTask?.finish()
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
        commitDeltaIfAny()
        recognitionTask?.finish()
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
