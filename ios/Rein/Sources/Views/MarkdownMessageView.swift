import SwiftUI
import UIKit

/// Rich native Markdown renderer tailored for AI coding agents on iOS:
/// Supports H1–H6, GFM pipe tables, fenced code blocks (with diff highlighting & copy),
/// nested unordered/ordered/task lists with hanging indents, blockquotes, horizontal rules,
/// and styled inline code chips.
struct MarkdownMessageView: View, Equatable {
    let text: String

    static func == (lhs: MarkdownMessageView, rhs: MarkdownMessageView) -> Bool {
        lhs.text == rhs.text
    }

    private var blocks: [MarkdownBlock] {
        MarkdownParser.parse(text)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            ForEach(blocks) { block in
                switch block.kind {
                case .heading(let level, let content):
                    HeadingView(level: level, content: content)

                case .paragraph(let content):
                    InlineMarkdownText(content)
                        .font(.system(size: 15.5))
                        .lineSpacing(5.5)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)

                case .code(let language, let code):
                    CodeBlockCard(language: language, code: code)

                case .table(let headers, let alignments, let rows):
                    MarkdownTableView(headers: headers, alignments: alignments, rows: rows)

                case .list(let items):
                    MarkdownListView(items: items)

                case .blockquote(let alertKind, let content):
                    BlockquoteView(alertKind: alertKind, content: content)

                case .thematicBreak:
                    Divider()
                        .padding(.vertical, 6)
                }
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - AST Model

private struct MarkdownBlock: Identifiable {
    let id: Int
    let kind: Kind

    enum Kind {
        case heading(level: Int, text: String)
        case paragraph(String)
        case code(language: String?, code: String)
        case table(headers: [String], alignments: [HorizontalAlignment], rows: [[String]])
        case list([MarkdownListItem])
        case blockquote(alert: AlertKind?, text: String)
        case thematicBreak
    }

    enum AlertKind {
        case note, tip, important, warning, caution

        var label: String {
            switch self {
            case .note: return "说明"
            case .tip: return "提示"
            case .important: return "重要"
            case .warning: return "注意"
            case .caution: return "警告"
            }
        }

        var icon: String {
            switch self {
            case .note: return "info.circle.fill"
            case .tip: return "lightbulb.fill"
            case .important: return "exclamationmark.bubble.fill"
            case .warning: return "exclamationmark.triangle.fill"
            case .caution: return "flame.fill"
            }
        }

        var color: Color {
            switch self {
            case .note: return .blue
            case .tip: return .green
            case .important: return .purple
            case .warning: return .orange
            case .caution: return .red
            }
        }
    }
}

private struct MarkdownListItem: Identifiable {
    let id: Int
    let indent: Int
    let marker: Marker
    let text: String

    enum Marker {
        case bullet
        case ordered(String)
        case task(checked: Bool)
    }
}

// MARK: - Parser

private enum MarkdownParser {
    static func parse(_ input: String) -> [MarkdownBlock] {
        let lines = input.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var nextId = 0
        var i = 0

        func emit(_ kind: MarkdownBlock.Kind) {
            blocks.append(MarkdownBlock(id: nextId, kind: kind))
            nextId += 1
        }

        while i < lines.count {
            let raw = lines[i]
            let trimmed = raw.trimmingCharacters(in: .whitespaces)

            // Skip blank lines
            if trimmed.isEmpty {
                i += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let fence = trimmed.hasPrefix("```") ? "```" : "~~~"
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                i += 1
                while i < lines.count {
                    if lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                        i += 1
                        break
                    }
                    codeLines.append(lines[i])
                    i += 1
                }
                emit(.code(language: lang.isEmpty ? nil : lang, code: codeLines.joined(separator: "\n")))
                continue
            }

            // 2. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                emit(.thematicBreak)
                i += 1
                continue
            }

            // 3. ATX Heading (# .. ######)
            if let (level, text) = parseHeading(trimmed) {
                emit(.heading(level: level, text: text))
                i += 1
                continue
            }

            // 4. GFM Pipe Table (header row + separator row)
            if i + 1 < lines.count,
               trimmed.contains("|"),
               let alignments = parseTableSeparator(lines[i + 1]) {
                let headers = splitTableRow(raw)
                var rows: [[String]] = []
                i += 2
                while i < lines.count {
                    let rowLine = lines[i].trimmingCharacters(in: .whitespaces)
                    if rowLine.isEmpty || !rowLine.contains("|") {
                        break
                    }
                    let cells = splitTableRow(lines[i])
                    rows.append(cells)
                    i += 1
                }
                emit(.table(headers: headers, alignments: alignments, rows: rows))
                continue
            }

            // 5. Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let qt = lines[i].trimmingCharacters(in: .whitespaces)
                    if qt.hasPrefix(">") {
                        var body = String(qt.dropFirst())
                        if body.hasPrefix(" ") { body.removeFirst() }
                        quoteLines.append(body)
                        i += 1
                    } else {
                        break
                    }
                }
                var alert: MarkdownBlock.AlertKind?
                if let first = quoteLines.first?.trimmingCharacters(in: .whitespaces) {
                    switch first.uppercased() {
                    case "[!NOTE]": alert = .note; quoteLines.removeFirst()
                    case "[!TIP]": alert = .tip; quoteLines.removeFirst()
                    case "[!IMPORTANT]": alert = .important; quoteLines.removeFirst()
                    case "[!WARNING]": alert = .warning; quoteLines.removeFirst()
                    case "[!CAUTION]": alert = .caution; quoteLines.removeFirst()
                    default: break
                    }
                }
                emit(.blockquote(alert: alert, text: quoteLines.joined(separator: "\n")))
                continue
            }

            // 6. List block (unordered, ordered, task)
            if parseListItem(raw, id: 0) != nil {
                var items: [MarkdownListItem] = []
                var itemId = 0
                while i < lines.count {
                    let current = lines[i]
                    let ct = current.trimmingCharacters(in: .whitespaces)
                    if ct.isEmpty {
                        // Look ahead: if next non-empty line continues list, keep going
                        if i + 1 < lines.count, parseListItem(lines[i + 1], id: 0) != nil {
                            i += 1
                            continue
                        }
                        break
                    }
                    if let item = parseListItem(current, id: itemId) {
                        items.append(item)
                        itemId += 1
                        i += 1
                    } else if current.hasPrefix("  ") || current.hasPrefix("\t"), let last = items.popLast() {
                        // Continuation line of previous list item
                        items.append(
                            MarkdownListItem(
                                id: last.id,
                                indent: last.indent,
                                marker: last.marker,
                                text: last.text + "\n" + ct
                            )
                        )
                        i += 1
                    } else {
                        break
                    }
                }
                emit(.list(items))
                continue
            }

            // 7. Paragraph (merge contiguous plain lines)
            var paraLines: [String] = []
            while i < lines.count {
                let cur = lines[i]
                let ct = cur.trimmingCharacters(in: .whitespaces)
                if ct.isEmpty
                    || ct.hasPrefix("```")
                    || ct.hasPrefix("~~~")
                    || ct.hasPrefix(">")
                    || isThematicBreak(ct)
                    || parseHeading(ct) != nil
                    || parseListItem(cur, id: 0) != nil
                    || (i + 1 < lines.count && ct.contains("|") && parseTableSeparator(lines[i + 1]) != nil) {
                    break
                }
                paraLines.append(cur)
                i += 1
            }
            if !paraLines.isEmpty {
                emit(.paragraph(paraLines.joined(separator: "\n")))
            } else {
                // Safety fallback so loop always advances
                emit(.paragraph(raw))
                i += 1
            }
        }

        return blocks
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        guard stripped.count >= 3 else { return false }
        return stripped.allSatisfy({ $0 == "-" })
            || stripped.allSatisfy({ $0 == "*" })
            || stripped.allSatisfy({ $0 == "_" })
    }

    private static func parseHeading(_ trimmed: String) -> (Int, String)? {
        var count = 0
        for ch in trimmed {
            if ch == "#" { count += 1 } else { break }
        }
        guard (1...6).contains(count) else { return nil }
        let rest = trimmed.dropFirst(count)
        guard rest.first == " " else { return nil }
        let title = String(rest.dropFirst()).trimmingCharacters(in: .whitespaces)
        return title.isEmpty ? nil : (count, title)
    }

    private static func parseTableSeparator(_ line: String) -> [HorizontalAlignment]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|"), trimmed.contains("-") else { return nil }
        let cells = splitTableRow(trimmed)
        guard !cells.isEmpty else { return nil }

        var alignments: [HorizontalAlignment] = []
        for cell in cells {
            let c = cell.trimmingCharacters(in: .whitespaces)
            guard !c.isEmpty else { return nil }
            let leftColon = c.hasPrefix(":")
            let rightColon = c.hasSuffix(":")
            let core = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard core.count >= 2 && core.allSatisfy({ $0 == "-" }) else { return nil }
            if leftColon && rightColon {
                alignments.append(.center)
            } else if rightColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") { s.removeLast() }
        return s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func parseListItem(_ raw: String, id: Int) -> MarkdownListItem? {
        var leadingSpaces = 0
        for ch in raw {
            if ch == " " { leadingSpaces += 1 }
            else if ch == "\t" { leadingSpaces += 2 }
            else { break }
        }
        let indent = min(leadingSpaces / 2, 3)
        let content = String(raw.drop(while: { $0 == " " || $0 == "\t" }))

        // Task list: - [x] / - [ ]
        if content.hasPrefix("- [x] ") || content.hasPrefix("- [X] ") || content.hasPrefix("* [x] ") {
            return MarkdownListItem(id: id, indent: indent, marker: .task(checked: true), text: String(content.dropFirst(6)))
        }
        if content.hasPrefix("- [ ] ") || content.hasPrefix("* [ ] ") {
            return MarkdownListItem(id: id, indent: indent, marker: .task(checked: false), text: String(content.dropFirst(6)))
        }

        // Unordered list: -, *, +
        if content.hasPrefix("- ") || content.hasPrefix("* ") || content.hasPrefix("+ ") {
            return MarkdownListItem(id: id, indent: indent, marker: .bullet, text: String(content.dropFirst(2)))
        }

        // Ordered list: 1. / 12. / 1)
        var digits = ""
        for ch in content {
            if ch.isNumber { digits.append(ch) } else { break }
        }
        if !digits.isEmpty && digits.count <= 4 {
            let afterDigits = content.dropFirst(digits.count)
            if afterDigits.hasPrefix(". ") || afterDigits.hasPrefix(") ") {
                let text = String(afterDigits.dropFirst(2))
                return MarkdownListItem(id: id, indent: indent, marker: .ordered("\(digits)."), text: text)
            }
        }

        return nil
    }
}

// MARK: - Block Views

private struct HeadingView: View {
    let level: Int
    let content: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            InlineMarkdownText(content)
                .font(headingFont)
                .foregroundStyle(level >= 5 ? .secondary : .primary)
                .lineSpacing(3)
                .frame(maxWidth: .infinity, alignment: .leading)

            if level <= 2 {
                Divider()
                    .opacity(level == 1 ? 0.8 : 0.45)
            }
        }
        .padding(.top, topPadding)
        .padding(.bottom, 2)
    }

    private var headingFont: Font {
        switch level {
        case 1: return .system(size: 20, weight: .bold)
        case 2: return .system(size: 18, weight: .bold)
        case 3: return .system(size: 16.5, weight: .semibold)
        case 4: return .system(size: 15.5, weight: .semibold)
        default: return .system(size: 14.5, weight: .semibold)
        }
    }

    private var topPadding: CGFloat {
        switch level {
        case 1, 2: return 10
        case 3: return 8
        default: return 6
        }
    }
}

private struct MarkdownListView: View {
    let items: [MarkdownListItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(items) { item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    markerView(item)
                        .frame(minWidth: markerWidth(item), alignment: .trailing)

                    InlineMarkdownText(item.text)
                        .font(.system(size: 15.5))
                        .lineSpacing(5)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, CGFloat(item.indent) * 16)
            }
        }
    }

    private func markerWidth(_ item: MarkdownListItem) -> CGFloat {
        switch item.marker {
        case .ordered: return 22
        case .bullet, .task: return 14
        }
    }

    @ViewBuilder
    private func markerView(_ item: MarkdownListItem) -> some View {
        switch item.marker {
        case .bullet:
            Text(item.indent == 0 ? "•" : (item.indent == 1 ? "◦" : "▪"))
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(.secondary)

        case .ordered(let num):
            Text(num)
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.secondary)

        case .task(let checked):
            Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 14))
                .foregroundStyle(checked ? .green : .secondary)
        }
    }
}

private struct MarkdownTableView: View {
    let headers: [String]
    let alignments: [HorizontalAlignment]
    let rows: [[String]]

    private var columnCount: Int {
        max(headers.count, alignments.count, rows.map(\.count).max() ?? 0)
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                // Header Row
                GridRow {
                    ForEach(0..<columnCount, id: \.self) { col in
                        let text = col < headers.count ? headers[col] : ""
                        InlineMarkdownText(text)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .frame(minWidth: 90, maxWidth: 240, alignment: frameAlignment(col))
                    }
                }
                .background(Color(.tertiarySystemFill))

                Divider()

                // Data Rows
                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    GridRow {
                        ForEach(0..<columnCount, id: \.self) { col in
                            let text = col < row.count ? row[col] : ""
                            InlineMarkdownText(text)
                                .font(.system(size: 13.5))
                                .lineSpacing(3)
                                .foregroundStyle(.primary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .frame(minWidth: 90, maxWidth: 240, alignment: frameAlignment(col))
                        }
                    }
                    .background(rowIdx.isMultiple(of: 2) ? Color.clear : Color(.secondarySystemBackground).opacity(0.6))

                    if rowIdx < rows.count - 1 {
                        Divider().opacity(0.5)
                    }
                }
            }
        }
        .background(Color(.secondarySystemBackground).opacity(0.5))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color(.separator).opacity(0.4), lineWidth: 0.6)
        )
        .padding(.vertical, 2)
    }

    private func frameAlignment(_ col: Int) -> Alignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .center: return .center
        case .trailing: return .trailing
        default: return .leading
        }
    }
}

private struct BlockquoteView: View {
    let alertKind: MarkdownBlock.AlertKind?
    let content: String

    var body: some View {
        let tint = alertKind?.color ?? .secondary
        HStack(alignment: .top, spacing: 10) {
            Capsule()
                .fill(tint.opacity(alertKind != nil ? 0.85 : 0.45))
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 4) {
                if let alertKind {
                    Label(alertKind.label, systemImage: alertKind.icon)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(alertKind.color)
                }
                InlineMarkdownText(content)
                    .font(.system(size: 14.5))
                    .lineSpacing(4.5)
                    .foregroundStyle(alertKind != nil ? .primary : .secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            (alertKind?.color.opacity(0.08) ?? Color(.secondarySystemBackground).opacity(0.7)),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
    }
}

private struct CodeBlockCard: View {
    let language: String?
    let code: String
    @State private var copied = false

    private var isDiff: Bool {
        language?.lowercased() == "diff"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language?.lowercased() ?? "code")
                    .font(.caption2.weight(.semibold).monospaced())
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? .green : .secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color(.tertiarySystemFill))

            ScrollView(.horizontal, showsIndicators: false) {
                if isDiff {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(code.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                            Text(line.isEmpty ? " " : line)
                                .font(.system(size: 12.5, design: .monospaced))
                                .foregroundStyle(diffColor(for: line))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 4)
                                .background(diffBg(for: line))
                        }
                    }
                    .padding(10)
                } else {
                    Text(code)
                        .font(.system(size: 13, design: .monospaced))
                        .lineSpacing(3.5)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .background(Color(.secondarySystemBackground))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color(.separator).opacity(0.38), lineWidth: 0.6)
        )
        .padding(.vertical, 2)
    }

    private func diffColor(for line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return .green }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return .red }
        if line.hasPrefix("@@") { return .blue }
        return .primary
    }

    private func diffBg(for line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return .green.opacity(0.1) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return .red.opacity(0.1) }
        return .clear
    }
}

// MARK: - Inline Markdown with Styled Code Chips

private struct InlineMarkdownText: View {
    let raw: String

    init(_ raw: String) {
        self.raw = raw
    }

    var body: some View {
        Text(Self.attributed(raw))
    }

    private static func attributed(_ str: String) -> AttributedString {
        guard var attr = try? AttributedString(
            markdown: str,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) else {
            return AttributedString(str)
        }

        for run in attr.runs {
            // Strip accidental auto-links for bare filenames like README.md / foo.py
            if let link = run.link,
               link.scheme != "http" && link.scheme != "https" {
                attr[run.range].link = nil
            }

            // Highlight inline `code` with subtle tinted background & crisp monospace font
            if let intent = run.inlinePresentationIntent, intent.contains(.code) {
                attr[run.range].font = .system(size: 13.5, weight: .medium, design: .monospaced)
                attr[run.range].backgroundColor = Color(.tertiarySystemFill)
                attr[run.range].foregroundColor = Color.accentColor
            }
        }

        return attr
    }
}
