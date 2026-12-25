import SwiftUI
import UIKit

// MARK: - Structured Question Parser

struct ParsedQuestionOption: Identifiable, Hashable {
    let id: String          // e.g. "1"
    let indexLabel: String  // e.g. "1"
    let text: String
    let isRecommended: Bool
}

struct ParsedQuestion: Identifiable, Hashable {
    let id: Int
    let prompt: String
    let options: [ParsedQuestionOption]
}

struct ParsedQuestionMessage {
    let intro: String?
    let questions: [ParsedQuestion]
    let outro: String?

    /// Detects structured choice blocks such as Antigravity `ask_question` output:
    /// ```
    /// Question title?
    /// - [1] (Recommended) Option A
    /// - [2] Option B
    /// ```
    static func parse(_ raw: String) -> ParsedQuestionMessage? {
        let lines = raw.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")

        var questions: [ParsedQuestion] = []
        var introLines: [String] = []
        var outroLines: [String] = []
        var pendingBuffer: [String] = []
        var currentQuestionPrompt: String?
        var currentOptions: [ParsedQuestionOption] = []
        var sawAnyQuestion = false
        var nextQuestionId = 1

        func flushQuestion() {
            if let prompt = currentQuestionPrompt, currentOptions.count >= 2 {
                questions.append(
                    ParsedQuestion(
                        id: nextQuestionId,
                        prompt: prompt,
                        options: currentOptions
                    )
                )
                nextQuestionId += 1
                sawAnyQuestion = true
            } else if let prompt = currentQuestionPrompt {
                // Not enough options -> push back to prose
                if sawAnyQuestion {
                    outroLines.append(prompt)
                } else {
                    introLines.append(prompt)
                }
            }
            currentQuestionPrompt = nil
            currentOptions = []
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if let option = parseBracketedOption(trimmed) {
                if currentQuestionPrompt == nil {
                    // Take the last non-empty buffered line as the question title
                    while let last = pendingBuffer.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
                        pendingBuffer.removeLast()
                    }
                    if let promptLine = pendingBuffer.popLast() {
                        currentQuestionPrompt = cleanQuestionPrompt(promptLine)
                    } else {
                        currentQuestionPrompt = "请选择一项"
                    }
                    // Remaining earlier buffered lines belong to intro (or outro)
                    if !pendingBuffer.isEmpty {
                        if sawAnyQuestion {
                            outroLines.append(contentsOf: pendingBuffer)
                        } else {
                            introLines.append(contentsOf: pendingBuffer)
                        }
                        pendingBuffer.removeAll()
                    }
                }
                currentOptions.append(option)
            } else if currentQuestionPrompt != nil {
                if trimmed.isEmpty {
                    // Blank line ends current question block
                    flushQuestion()
                } else {
                    // Non-option text after options: flush current question and buffer this line
                    flushQuestion()
                    pendingBuffer.append(line)
                }
            } else {
                pendingBuffer.append(line)
            }
        }

        flushQuestion()
        if !pendingBuffer.isEmpty {
            if sawAnyQuestion {
                outroLines.append(contentsOf: pendingBuffer)
            } else {
                introLines.append(contentsOf: pendingBuffer)
            }
        }

        guard !questions.isEmpty else { return nil }

        let intro = introLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let outro = outroLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return ParsedQuestionMessage(
            intro: intro.isEmpty ? nil : intro,
            questions: questions,
            outro: outro.isEmpty ? nil : outro
        )
    }

    private static func cleanQuestionPrompt(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Strip leading markdown heading hashes or bold markers
        while s.hasPrefix("#") { s.removeFirst() }
        s = s.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("**") && s.hasSuffix("**") && s.count > 4 {
            s = String(s.dropFirst(2).dropLast(2))
        }
        return s
    }

    /// Parses `- [1] (Recommended) ...`, `* [2] ...`, `[1] ...`
    private static func parseBracketedOption(_ trimmed: String) -> ParsedQuestionOption? {
        var s = trimmed
        if s.hasPrefix("- ") || s.hasPrefix("* ") || s.hasPrefix("• ") {
            s = String(s.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        }
        guard s.hasPrefix("["), let closeIdx = s.firstIndex(of: "]") else {
            return nil
        }
        let numStr = String(s[s.index(after: s.startIndex)..<closeIdx]).trimmingCharacters(in: .whitespaces)
        guard !numStr.isEmpty, numStr.count <= 3, numStr.allSatisfy({ $0.isNumber || $0.isLetter }) else {
            return nil
        }
        var body = String(s[s.index(after: closeIdx)...]).trimmingCharacters(in: .whitespaces)
        guard !body.isEmpty else { return nil }

        var isRecommended = false
        let recPrefixes = ["(Recommended)", "（Recommended）", "(推荐)", "（推荐）", "【推荐】", "[推荐]"]
        for prefix in recPrefixes {
            if body.localizedCaseInsensitiveContains(prefix) {
                isRecommended = true
                body = body.replacingOccurrences(of: prefix, with: "", options: [.caseInsensitive])
                    .trimmingCharacters(in: .whitespaces)
            }
        }

        return ParsedQuestionOption(
            id: numStr,
            indexLabel: numStr,
            text: body,
            isRecommended: isRecommended
        )
    }
}

// MARK: - Interactive Question Picker View

struct InteractiveQuestionCardView: View {
    let parsed: ParsedQuestionMessage
    let isInteractive: Bool
    let onSubmit: (String) -> Void

    @State private var selections: [Int: String] = [:]       // questionId -> optionId ("__other__" for custom)
    @State private var customTexts: [Int: String] = [:]      // questionId -> custom input
    @State private var submitted = false

    private var hasAnyRecommended: Bool {
        parsed.questions.contains { q in q.options.contains(where: \.isRecommended) }
    }

    private var answeredCount: Int {
        parsed.questions.filter { q in
            guard let sel = selections[q.id] else { return false }
            if sel == "__other__" {
                return !(customTexts[q.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            }
            return true
        }.count
    }

    private var canSubmit: Bool {
        !submitted && answeredCount > 0
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let intro = parsed.intro {
                MarkdownMessageView(text: intro)
            }

            if isInteractive && hasAnyRecommended && parsed.questions.count > 1 && !submitted {
                HStack {
                    Label("请选择以下问题（\(answeredCount)/\(parsed.questions.count)）", systemImage: "checklist")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        for q in parsed.questions {
                            if let rec = q.options.first(where: \.isRecommended) ?? q.options.first {
                                selections[q.id] = rec.id
                            }
                        }
                    } label: {
                        Label("全选推荐", systemImage: "sparkles")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                }
            }

            ForEach(parsed.questions) { question in
                QuestionBlockView(
                    question: question,
                    totalQuestions: parsed.questions.count,
                    selectedOptionId: selections[question.id],
                    customText: Binding(
                        get: { customTexts[question.id] ?? "" },
                        set: { customTexts[question.id] = $0 }
                    ),
                    isInteractive: isInteractive && !submitted,
                    onSelect: { optId in
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(.spring(response: 0.22, dampingFraction: 0.85)) {
                            selections[question.id] = optId
                        }
                    }
                )
            }

            if isInteractive && !submitted {
                Button {
                    submitSelections()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "paperplane.fill")
                            .font(.subheadline)
                        Text(
                            answeredCount == parsed.questions.count
                                ? "确认并提交选择"
                                : "提交已选内容（\(answeredCount)/\(parsed.questions.count)）"
                        )
                        .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
                .buttonStyle(.glassProminent)
                .disabled(!canSubmit)
            }

            if let outro = parsed.outro {
                MarkdownMessageView(text: outro)
            }
        }
    }

    private func submitSelections() {
        var lines: [String] = []
        for (idx, q) in parsed.questions.enumerated() {
            guard let sel = selections[q.id] else { continue }
            let answerText: String
            if sel == "__other__" {
                answerText = customTexts[q.id]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            } else if let opt = q.options.first(where: { $0.id == sel }) {
                answerText = "[\(opt.indexLabel)] \(opt.text)"
            } else {
                answerText = sel
            }
            guard !answerText.isEmpty else { continue }

            if parsed.questions.count == 1 {
                lines.append("我选择：\(answerText)")
            } else {
                lines.append("\(idx + 1). \(q.prompt)\n选择：\(answerText)")
            }
        }

        let payload = lines.joined(separator: "\n\n")
        guard !payload.isEmpty else { return }
        submitted = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        onSubmit(payload)
    }
}

private struct QuestionBlockView: View {
    let question: ParsedQuestion
    let totalQuestions: Int
    let selectedOptionId: String?
    @Binding var customText: String
    let isInteractive: Bool
    let onSelect: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if totalQuestions > 1 {
                    Text("Q\(question.id)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.14), in: Capsule())
                        .foregroundStyle(Color.accentColor)
                }
                Text(question.prompt)
                    .font(.system(size: 15.5, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineSpacing(3)
            }

            VStack(spacing: 8) {
                ForEach(question.options) { option in
                    let isSelected = selectedOptionId == option.id
                    Button {
                        if isInteractive {
                            onSelect(option.id)
                        }
                    } label: {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 18, weight: .medium))
                                .foregroundStyle(isSelected ? Color.accentColor : Color(.tertiaryLabel))
                                .padding(.top, 1)

                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text("选项 \(option.indexLabel)")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                    if option.isRecommended {
                                        Text("推荐")
                                            .font(.system(size: 10, weight: .semibold))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.indigo.opacity(0.15), in: Capsule())
                                            .foregroundStyle(.indigo)
                                    }
                                    Spacer()
                                }

                                Text(option.text)
                                    .font(.system(size: 14.5))
                                    .lineSpacing(4)
                                    .foregroundStyle(.primary)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(
                            isSelected
                                ? Color.accentColor.opacity(0.10)
                                : Color(.secondarySystemBackground),
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .stroke(
                                    isSelected ? Color.accentColor.opacity(0.65) : Color(.separator).opacity(0.25),
                                    lineWidth: isSelected ? 1.4 : 0.6
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(!isInteractive)
                }

                // Custom "Other" option when interactive
                if isInteractive {
                    let isOtherSelected = selectedOptionId == "__other__"
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            onSelect("__other__")
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: isOtherSelected ? "checkmark.circle.fill" : "circle")
                                    .font(.system(size: 18, weight: .medium))
                                    .foregroundStyle(isOtherSelected ? Color.accentColor : Color(.tertiaryLabel))
                                Text("其他（自定义补充）")
                                    .font(.system(size: 14.5))
                                    .foregroundStyle(.secondary)
                                Spacer()
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)

                        if isOtherSelected {
                            TextField("输入你的想法或要求...", text: $customText, axis: .vertical)
                                .font(.system(size: 14.5))
                                .lineLimit(1...4)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .padding(.horizontal, 12)
                                .padding(.bottom, 10)
                        }
                    }
                    .background(
                        isOtherSelected
                            ? Color.accentColor.opacity(0.08)
                            : Color(.secondarySystemBackground).opacity(0.65),
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(
                                isOtherSelected ? Color.accentColor.opacity(0.65) : Color(.separator).opacity(0.25),
                                lineWidth: isOtherSelected ? 1.4 : 0.6
                            )
                    )
                }
            }
        }
        .padding(14)
        .background(Color(.secondarySystemBackground).opacity(0.45), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(Color(.separator).opacity(0.3), lineWidth: 0.6)
        )
    }
}
