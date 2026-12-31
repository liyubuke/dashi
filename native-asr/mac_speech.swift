import Foundation
import AVFoundation
import Speech

// mac_speech.swift - Zero-latency continuous macOS Speech.framework recognizer (zh-CN)
// Emits newline-delimited JSON events to stdout:
// {"type":"status","message":"..."}
// {"type":"partial","text":"..."}
// {"type":"final","text":"..."}
// {"type":"error","message":"..."}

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
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var rolloverTimer: Timer?
    private var latestText: String = ""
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
            emit(["type": "error", "message": "macOS 语音识别器暂不可用（\(localeId)），请检查系统语音识别设置或切换本机 mlx-whisper。"])
            exit(3)
        }

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        if !isTapInstalled {
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
                self?.recognitionRequest?.append(buffer)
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

    private func beginRecognitionSegment() {
        if isStopping { return }
        rolloverTimer?.invalidate()
        recognitionTask?.cancel()
        recognitionTask = nil

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(macOS 10.15, *) {
            if speechRecognizer?.supportsOnDeviceRecognition == true {
                request.requiresOnDeviceRecognition = false
            }
        }
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }

        recognitionRequest = request
        latestText = ""

        recognitionTask = speechRecognizer?.recognitionTask(with: request) { [weak self] result, error in
            guard let self = self, !self.isStopping else { return }

            if let result = result {
                let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    self.latestText = text
                    if result.isFinal {
                        emit(["type": "final", "text": text])
                        self.latestText = ""
                        self.restartSegmentSoon()
                        return
                    } else {
                        emit(["type": "partial", "text": text])
                    }
                }
            }

            if let error = error {
                let nsErr = error as NSError
                // Ignore expected cancellation / end-of-segment errors during seamless rollover
                if !self.latestText.isEmpty {
                    emit(["type": "final", "text": self.latestText])
                    self.latestText = ""
                }
                if nsErr.code == 216 || nsErr.code == 203 || nsErr.code == 1110 {
                    self.restartSegmentSoon()
                } else {
                    emit(["type": "status", "message": "restarting"])
                    self.restartSegmentSoon()
                }
            }
        }

        // Apple SFSpeechRecognizer has a ~60s per-task ceiling; roll over cleanly every 48s
        rolloverTimer = Timer.scheduledTimer(withTimeInterval: 48.0, repeats: false) { [weak self] _ in
            guard let self = self, !self.isStopping else { return }
            self.flushAndRollover()
        }
    }

    private func flushAndRollover() {
        recognitionRequest?.endAudio()
        if !latestText.isEmpty {
            emit(["type": "final", "text": latestText])
            latestText = ""
        }
        restartSegmentSoon()
    }

    private func restartSegmentSoon() {
        if isStopping { return }
        rolloverTimer?.invalidate()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            self?.beginRecognitionSegment()
        }
    }

    func stop() {
        isStopping = true
        rolloverTimer?.invalidate()
        recognitionRequest?.endAudio()
        if !latestText.isEmpty {
            emit(["type": "final", "text": latestText])
            latestText = ""
        }
        recognitionTask?.cancel()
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
