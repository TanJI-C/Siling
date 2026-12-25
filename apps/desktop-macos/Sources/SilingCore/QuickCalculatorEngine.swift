import Foundation

/// Evaluated result from `QuickCalculatorEngine` for display in Quick Launcher.
public struct QuickCalculatorResult: Equatable, Sendable {
    public let expression: String
    public let value: Double
    public let formattedValue: String
    public let rawValue: String
    public let subtitleHint: String
    public let equationText: String

    public init(
        expression: String,
        value: Double,
        formattedValue: String,
        rawValue: String,
        subtitleHint: String,
        equationText: String
    ) {
        self.expression = expression
        self.value = value
        self.formattedValue = formattedValue
        self.rawValue = rawValue
        self.subtitleHint = subtitleHint
        self.equationText = equationText
    }
}

/// Pure-Swift, crash-safe recursive-descent expression calculator for Quick Launcher.
/// Supports arithmetic (`+ - * / ^ ** % !`), parentheses (with implicit multiplication &
/// auto-closed trailing parens), full-width/Chinese operator symbols (`＋ － × ÷ （ ） ％ ＝`),
/// percentages (`50%`, `100 + 20%`, `200 - 15%`), modulo (`10 % 3`, `10 mod 3`),
/// hex/binary/octal literals (`0xFF`, `0b1010`, `0o755`), degree suffixes (`sin(30°)`, `cos(60deg)`),
/// constants (`pi`, `π`, `e`, `tau`, `τ`), and common math functions (`sqrt`, `cbrt`, `abs`,
/// `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `ln`, `log`, `log2`, `log10`, `exp`, `pow`,
/// `min`, `max`, `avg`, `mean`, `sum`, `floor`, `ceil`, `round`, `mod`).
public enum QuickCalculatorEngine {
    private enum BaseKind {
        case hex
        case binary
        case octal
    }

    private enum Token: Equatable {
        case number(Double, String, BaseKind?)
        case identifier(String)
        case plus
        case minus
        case multiply
        case divide
        case percent
        case power
        case factorial
        case sqrtPrefix
        case degree
        case lparen
        case rparen
        case comma
    }

    private struct EvalValue {
        let value: Double
        let isPercent: Bool
    }

    private static let posixLocale = Locale(identifier: "en_US_POSIX")
    private static let maxSafeExactInt: Double = 9_007_199_254_740_992 // 2^53

    /// Evaluates a raw search bar query and returns a `QuickCalculatorResult` only when the
    /// query represents an unambiguous, valid mathematical computation.
    /// Returns `nil` for plain numbers (e.g. "2026"), ISO dates ("2026-12-15"), incomplete
    /// expressions ("12 +"), or non-math search text ("EasyConnect", "report.pdf").
    public static func evaluate(_ rawInput: String) -> QuickCalculatorResult? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 256 else { return nil }

        // Normalize full-width & typographic math symbols before inspection.
        var normalized = normalizeSymbols(trimmed)
        normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }

        var hasExplicitEquals = false
        if normalized.hasPrefix("=") {
            hasExplicitEquals = true
            normalized = String(normalized.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if normalized.hasSuffix("=") {
            hasExplicitEquals = true
            normalized = String(normalized.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !normalized.isEmpty, !normalized.contains("=") else { return nil }

        // Avoid hijacking ISO dates like "2026-12-15" (common for Siling daily notes) unless prefixed/suffixed with "=".
        if !hasExplicitEquals && looksLikeISODate(normalized) {
            return nil
        }

        guard let lexResult = tokenize(normalized), !lexResult.tokens.isEmpty else {
            return nil
        }

        var parser = Parser(tokens: lexResult.tokens)
        guard let evaluated = parser.parseExpression(), parser.isAtEnd else {
            return nil
        }
        guard evaluated.value.isFinite else { return nil }

        // Require an actual calculation (operator, function, base literal, unit, or explicit "="),
        // so bare numbers like "2026" or bare words like "e" don't hijack app/file search.
        let isMeaningful = hasExplicitEquals
            || parser.usedOperation
            || parser.usedFunction
            || lexResult.hasBaseLiteral
        guard isMeaningful else { return nil }

        let cleanedValue = abs(evaluated.value) < 1e-300 ? 0.0 : evaluated.value
        let (rawStr, formattedStr) = formatNumber(cleanedValue)
        let displayExpr = formatDisplayExpression(normalized, autoClosedParens: parser.autoClosedParenCount)
        let equation = "\(displayExpr) = \(rawStr)"
        let subtitle = buildSubtitleHint(
            value: cleanedValue,
            hasBaseLiteral: lexResult.hasBaseLiteral,
            preferredBase: lexResult.preferredBase
        )

        return QuickCalculatorResult(
            expression: displayExpr,
            value: cleanedValue,
            formattedValue: formattedStr,
            rawValue: rawStr,
            subtitleHint: subtitle,
            equationText: equation
        )
    }

    // MARK: - Normalization & Guards

    private static func normalizeSymbols(_ input: String) -> String {
        var out = ""
        out.reserveCapacity(input.count)
        for ch in input {
            switch ch {
            case "＋": out.append("+")
            case "－", "−", "–": out.append("-")
            case "×", "＊", "✕", "✖": out.append("*")
            case "÷", "／": out.append("/")
            case "（": out.append("(")
            case "）": out.append(")")
            case "％": out.append("%")
            case "＾": out.append("^")
            case "＝": out.append("=")
            case "，": out.append(",")
            case "！": out.append("!")
            case "π", "Π": out.append("pi")
            case "τ", "Τ": out.append("tau")
            default: out.append(ch)
            }
        }
        return out
    }

    private static func looksLikeISODate(_ text: String) -> Bool {
        // Strict YYYY-MM-DD (no spaces) with valid month 01...12 and day 01...31
        guard text.count == 10 else { return false }
        let chars = Array(text)
        guard chars[4] == "-", chars[7] == "-" else { return false }
        let digitIndices = [0, 1, 2, 3, 5, 6, 8, 9]
        for idx in digitIndices {
            guard chars[idx].isASCII && chars[idx].isNumber else { return false }
        }
        guard let year = Int(String(chars[0...3])),
              let month = Int(String(chars[5...6])),
              let day = Int(String(chars[8...9])) else {
            return false
        }
        return (1900...2199).contains(year) && (1...12).contains(month) && (1...31).contains(day)
    }

    // MARK: - Tokenizer

    private struct LexResult {
        let tokens: [Token]
        let hasBaseLiteral: Bool
        let preferredBase: BaseKind?
    }

    private static func tokenize(_ input: String) -> LexResult? {
        let chars = Array(input)
        let n = chars.count
        var i = 0
        var tokens: [Token] = []
        var parenIsFunctionStack: [Bool] = []
        var hasBaseLiteral = false
        var preferredBase: BaseKind? = nil

        while i < n {
            let ch = chars[i]
            if ch.isWhitespace {
                i += 1
                continue
            }

            // Base literals: 0x..., 0b..., 0o...
            if ch == "0", i + 1 < n {
                let next = chars[i + 1]
                if next == "x" || next == "X" {
                    let start = i + 2
                    var j = start
                    while j < n && (isHexDigit(chars[j]) || chars[j] == "_") {
                        j += 1
                    }
                    let digits = String(chars[start..<j]).replacingOccurrences(of: "_", with: "")
                    guard !digits.isEmpty, let intVal = UInt64(digits, radix: 16) else { return nil }
                    tokens.append(.number(Double(intVal), String(chars[i..<j]), .hex))
                    hasBaseLiteral = true
                    if preferredBase == nil { preferredBase = .hex }
                    i = j
                    continue
                } else if next == "b" || next == "B" {
                    let start = i + 2
                    var j = start
                    while j < n && (chars[j] == "0" || chars[j] == "1" || chars[j] == "_") {
                        j += 1
                    }
                    let digits = String(chars[start..<j]).replacingOccurrences(of: "_", with: "")
                    guard !digits.isEmpty, let intVal = UInt64(digits, radix: 2) else { return nil }
                    tokens.append(.number(Double(intVal), String(chars[i..<j]), .binary))
                    hasBaseLiteral = true
                    if preferredBase == nil { preferredBase = .binary }
                    i = j
                    continue
                } else if next == "o" || next == "O" {
                    let start = i + 2
                    var j = start
                    while j < n && (("0"..."7").contains(chars[j]) || chars[j] == "_") {
                        j += 1
                    }
                    let digits = String(chars[start..<j]).replacingOccurrences(of: "_", with: "")
                    guard !digits.isEmpty, let intVal = UInt64(digits, radix: 8) else { return nil }
                    tokens.append(.number(Double(intVal), String(chars[i..<j]), .octal))
                    hasBaseLiteral = true
                    if preferredBase == nil { preferredBase = .octal }
                    i = j
                    continue
                }
            }

            // Decimal number (supports optional thousands grouping when outside function args, and scientific notation)
            if isASCIIDigit(ch) || (ch == "." && i + 1 < n && isASCIIDigit(chars[i + 1])) {
                let start = i
                var numBuf = ""
                let allowThousandsComma = !(parenIsFunctionStack.last ?? false)

                if ch != "." {
                    var intDigits = 0
                    while i < n && isASCIIDigit(chars[i]) {
                        numBuf.append(chars[i])
                        intDigits += 1
                        i += 1
                    }
                    // Consume thousands-grouped chunks ",DDD" when valid (1-3 leading digits, exact 3-digit groups)
                    if allowThousandsComma && intDigits >= 1 && intDigits <= 3 {
                        while i + 3 < n && chars[i] == ","
                                && isASCIIDigit(chars[i + 1])
                                && isASCIIDigit(chars[i + 2])
                                && isASCIIDigit(chars[i + 3])
                                && (i + 4 == n || !isASCIIDigit(chars[i + 4])) {
                            numBuf.append(chars[i + 1])
                            numBuf.append(chars[i + 2])
                            numBuf.append(chars[i + 3])
                            i += 4
                        }
                    }
                }

                if i < n && chars[i] == "." {
                    numBuf.append(".")
                    i += 1
                    var fracDigits = 0
                    while i < n && isASCIIDigit(chars[i]) {
                        numBuf.append(chars[i])
                        fracDigits += 1
                        i += 1
                    }
                    // Reject malformed numbers like "1.2.3"
                    if i < n && chars[i] == "." {
                        return nil
                    }
                    if fracDigits == 0 && numBuf == "." {
                        return nil
                    }
                }

                // Optional scientific notation exponent: e.g. 1e6, 2.5e-3, 1E+5
                if i < n && (chars[i] == "e" || chars[i] == "E") {
                    var expPos = i + 1
                    var expBuf = "e"
                    if expPos < n && (chars[expPos] == "+" || chars[expPos] == "-") {
                        expBuf.append(chars[expPos])
                        expPos += 1
                    }
                    let expDigitStart = expPos
                    while expPos < n && isASCIIDigit(chars[expPos]) {
                        expBuf.append(chars[expPos])
                        expPos += 1
                    }
                    if expPos > expDigitStart {
                        numBuf.append(expBuf)
                        i = expPos
                    }
                }

                guard let val = Double(numBuf), val.isFinite else { return nil }
                tokens.append(.number(val, String(chars[start..<i]), nil))
                continue
            }

            // Identifiers (function names, constants, word operators)
            if isASCIILetter(ch) {
                let start = i
                while i < n && (isASCIILetter(chars[i]) || isASCIIDigit(chars[i]) || chars[i] == "_") {
                    i += 1
                }
                let word = String(chars[start..<i]).lowercased()
                tokens.append(.identifier(word))
                continue
            }

            // Operators & punctuation
            switch ch {
            case "+":
                tokens.append(.plus)
                i += 1
            case "-":
                tokens.append(.minus)
                i += 1
            case "*":
                if i + 1 < n && chars[i + 1] == "*" {
                    tokens.append(.power)
                    i += 2
                } else {
                    tokens.append(.multiply)
                    i += 1
                }
            case "/":
                tokens.append(.divide)
                i += 1
            case "%":
                tokens.append(.percent)
                i += 1
            case "^":
                tokens.append(.power)
                i += 1
            case "!":
                tokens.append(.factorial)
                i += 1
            case "√":
                tokens.append(.sqrtPrefix)
                i += 1
            case "°":
                tokens.append(.degree)
                i += 1
            case "(":
                let isFn: Bool
                if case .identifier(let ident) = tokens.last, isKnownFunction(ident) {
                    isFn = true
                } else {
                    isFn = false
                }
                parenIsFunctionStack.append(isFn)
                tokens.append(.lparen)
                i += 1
            case ")":
                if !parenIsFunctionStack.isEmpty {
                    parenIsFunctionStack.removeLast()
                }
                tokens.append(.rparen)
                i += 1
            case ",":
                tokens.append(.comma)
                i += 1
            default:
                return nil
            }
        }

        return LexResult(tokens: tokens, hasBaseLiteral: hasBaseLiteral, preferredBase: preferredBase)
    }

    private static func isASCIIDigit(_ ch: Character) -> Bool {
        ch >= "0" && ch <= "9"
    }

    private static func isHexDigit(_ ch: Character) -> Bool {
        (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F")
    }

    private static func isASCIILetter(_ ch: Character) -> Bool {
        (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")
    }

    private static func isKnownFunction(_ name: String) -> Bool {
        switch name {
        case "sqrt", "cbrt", "abs",
             "sin", "cos", "tan", "asin", "acos", "atan",
             "sind", "cosd", "tand",
             "ln", "log", "log2", "log10", "exp",
             "pow", "min", "max", "avg", "mean", "sum",
             "floor", "ceil", "round", "mod":
            return true
        default:
            return false
        }
    }

    // MARK: - Recursive Descent Parser

    private struct Parser {
        let tokens: [Token]
        var index: Int = 0
        var usedOperation: Bool = false
        var usedFunction: Bool = false
        var autoClosedParenCount: Int = 0

        var isAtEnd: Bool { index >= tokens.count }

        private func peek(_ offset: Int = 0) -> Token? {
            let idx = index + offset
            guard idx >= 0 && idx < tokens.count else { return nil }
            return tokens[idx]
        }

        @discardableResult
        private mutating func advance() -> Token? {
            guard index < tokens.count else { return nil }
            let tok = tokens[index]
            index += 1
            return tok
        }

        mutating func parseExpression() -> EvalValue? {
            parseAddSub()
        }

        private mutating func parseAddSub() -> EvalValue? {
            guard var lhs = parseMulDiv() else { return nil }

            while let tok = peek() {
                switch tok {
                case .plus:
                    advance()
                    usedOperation = true
                    guard let rhs = parseMulDiv() else { return nil }
                    if !lhs.isPercent && rhs.isPercent {
                        lhs = EvalValue(value: lhs.value + lhs.value * rhs.value, isPercent: false)
                    } else {
                        lhs = EvalValue(value: lhs.value + rhs.value, isPercent: lhs.isPercent && rhs.isPercent)
                    }
                case .minus:
                    advance()
                    usedOperation = true
                    guard let rhs = parseMulDiv() else { return nil }
                    if !lhs.isPercent && rhs.isPercent {
                        lhs = EvalValue(value: lhs.value - lhs.value * rhs.value, isPercent: false)
                    } else {
                        lhs = EvalValue(value: lhs.value - rhs.value, isPercent: lhs.isPercent && rhs.isPercent)
                    }
                default:
                    return lhs
                }
            }
            return lhs
        }

        private mutating func parseMulDiv() -> EvalValue? {
            guard var lhs = parseUnary() else { return nil }

            while let tok = peek() {
                switch tok {
                case .multiply:
                    advance()
                    usedOperation = true
                    guard let rhs = parseUnary() else { return nil }
                    lhs = EvalValue(value: lhs.value * rhs.value, isPercent: false)

                case .divide:
                    advance()
                    usedOperation = true
                    guard let rhs = parseUnary(), rhs.value != 0 else { return nil }
                    lhs = EvalValue(value: lhs.value / rhs.value, isPercent: false)

                case .percent:
                    // Reached here only when `%` was NOT consumed as postfix percentage -> binary modulo
                    advance()
                    usedOperation = true
                    guard let rhs = parseUnary(), rhs.value != 0 else { return nil }
                    lhs = EvalValue(value: lhs.value.truncatingRemainder(dividingBy: rhs.value), isPercent: false)

                case .identifier("mod"):
                    advance()
                    usedOperation = true
                    guard let rhs = parseUnary(), rhs.value != 0 else { return nil }
                    lhs = EvalValue(value: lhs.value.truncatingRemainder(dividingBy: rhs.value), isPercent: false)

                case .lparen, .sqrtPrefix:
                    // Implicit multiplication: 2(3+4), (1+2)(3+4), 2√9
                    usedOperation = true
                    guard let rhs = parseUnary() else { return nil }
                    lhs = EvalValue(value: lhs.value * rhs.value, isPercent: false)

                case .identifier(let ident) where ident != "mod" && ident != "deg":
                    // Implicit multiplication: 2pi, 3sqrt(4), (1+1)e
                    usedOperation = true
                    guard let rhs = parseUnary() else { return nil }
                    lhs = EvalValue(value: lhs.value * rhs.value, isPercent: false)

                default:
                    return lhs
                }
            }
            return lhs
        }

        private mutating func parseUnary() -> EvalValue? {
            guard let tok = peek() else { return nil }
            switch tok {
            case .plus:
                advance()
                guard let inner = parseUnary() else { return nil }
                return EvalValue(value: inner.value, isPercent: inner.isPercent)
            case .minus:
                advance()
                guard let inner = parseUnary() else { return nil }
                return EvalValue(value: -inner.value, isPercent: inner.isPercent)
            case .sqrtPrefix:
                advance()
                usedFunction = true
                guard let inner = parseUnary(), inner.value >= 0 else { return nil }
                return EvalValue(value: sqrt(inner.value), isPercent: false)
            default:
                return parsePower()
            }
        }

        private mutating func parsePower() -> EvalValue? {
            guard let base = parsePostfix() else { return nil }
            if peek() == .power {
                advance()
                usedOperation = true
                guard let exponent = parseUnary() else { return nil }
                let result = pow(base.value, exponent.value)
                guard result.isFinite else { return nil }
                return EvalValue(value: result, isPercent: false)
            }
            return base
        }

        private mutating func parsePostfix() -> EvalValue? {
            guard var val = parsePrimary() else { return nil }

            while let tok = peek() {
                switch tok {
                case .factorial:
                    advance()
                    usedOperation = true
                    guard let fact = computeFactorial(val.value) else { return nil }
                    val = EvalValue(value: fact, isPercent: false)

                case .percent:
                    // Treat `%` as postfix percentage unless followed by a primary expression start (binary modulo like `10 % 3`)
                    if isStartOfPrimary(peek(1)) {
                        return val
                    }
                    advance()
                    usedOperation = true
                    val = EvalValue(value: val.value / 100.0, isPercent: true)

                case .degree, .identifier("deg"):
                    advance()
                    usedOperation = true
                    val = EvalValue(value: val.value * Double.pi / 180.0, isPercent: false)

                default:
                    return val
                }
            }
            return val
        }

        private mutating func parsePrimary() -> EvalValue? {
            guard let tok = peek() else { return nil }

            switch tok {
            case .number(let num, _, _):
                advance()
                return EvalValue(value: num, isPercent: false)

            case .lparen:
                advance()
                guard let inner = parseExpression() else { return nil }
                if peek() == .rparen {
                    advance()
                } else if isAtEnd {
                    autoClosedParenCount += 1
                } else {
                    return nil
                }
                return EvalValue(value: inner.value, isPercent: inner.isPercent)

            case .identifier(let name):
                advance()
                if peek() == .lparen {
                    // Function call
                    guard QuickCalculatorEngine.isKnownFunction(name) else { return nil }
                    advance() // consume '('
                    usedFunction = true
                    var args: [Double] = []
                    if peek() == .rparen {
                        return nil
                    }
                    while true {
                        guard let arg = parseExpression() else { return nil }
                        args.append(arg.value)
                        if peek() == .comma {
                            advance()
                            continue
                        }
                        if peek() == .rparen {
                            advance()
                            break
                        }
                        if isAtEnd {
                            autoClosedParenCount += 1
                            break
                        }
                        return nil
                    }
                    guard let fnVal = evaluateFunction(name, args: args) else { return nil }
                    return EvalValue(value: fnVal, isPercent: false)
                }

                // Known constants
                switch name {
                case "pi":
                    return EvalValue(value: Double.pi, isPercent: false)
                case "e":
                    return EvalValue(value: M_E, isPercent: false)
                case "tau":
                    return EvalValue(value: Double.pi * 2.0, isPercent: false)
                default:
                    return nil
                }

            default:
                return nil
            }
        }

        private func isStartOfPrimary(_ token: Token?) -> Bool {
            guard let token else { return false }
            switch token {
            case .number, .lparen, .sqrtPrefix:
                return true
            case .identifier(let name):
                return name != "mod" && name != "deg"
            default:
                return false
            }
        }

        private func computeFactorial(_ x: Double) -> Double? {
            guard x >= 0, x <= 170, x.rounded() == x else { return nil }
            let n = Int(x)
            if n <= 1 { return 1.0 }
            var acc = 1.0
            for k in 2...n {
                acc *= Double(k)
            }
            return acc.isFinite ? acc : nil
        }

        private func evaluateFunction(_ name: String, args: [Double]) -> Double? {
            switch name {
            case "sqrt":
                guard args.count == 1, args[0] >= 0 else { return nil }
                return sqrt(args[0])
            case "cbrt":
                guard args.count == 1 else { return nil }
                return cbrt(args[0])
            case "abs":
                guard args.count == 1 else { return nil }
                return abs(args[0])
            case "sin":
                guard args.count == 1 else { return nil }
                return snapTrigZero(sin(args[0]))
            case "cos":
                guard args.count == 1 else { return nil }
                return snapTrigZero(cos(args[0]))
            case "tan":
                guard args.count == 1 else { return nil }
                guard abs(cos(args[0])) >= 1e-14 else { return nil }
                return snapTrigZero(tan(args[0]))
            case "sind":
                guard args.count == 1 else { return nil }
                return snapTrigZero(sin(args[0] * Double.pi / 180.0))
            case "cosd":
                guard args.count == 1 else { return nil }
                return snapTrigZero(cos(args[0] * Double.pi / 180.0))
            case "tand":
                guard args.count == 1 else { return nil }
                let rad = args[0] * Double.pi / 180.0
                guard abs(cos(rad)) >= 1e-14 else { return nil }
                return snapTrigZero(tan(rad))
            case "asin":
                guard args.count == 1, (-1.0...1.0).contains(args[0]) else { return nil }
                return asin(args[0])
            case "acos":
                guard args.count == 1, (-1.0...1.0).contains(args[0]) else { return nil }
                return acos(args[0])
            case "atan":
                guard args.count == 1 else { return nil }
                return atan(args[0])
            case "ln":
                guard args.count == 1, args[0] > 0 else { return nil }
                return log(args[0])
            case "log":
                if args.count == 1 {
                    guard args[0] > 0 else { return nil }
                    return log10(args[0])
                } else if args.count == 2 {
                    guard args[0] > 0, args[1] > 0, args[1] != 1 else { return nil }
                    return log(args[0]) / log(args[1])
                }
                return nil
            case "log2":
                guard args.count == 1, args[0] > 0 else { return nil }
                return log2(args[0])
            case "log10":
                guard args.count == 1, args[0] > 0 else { return nil }
                return log10(args[0])
            case "exp":
                guard args.count == 1 else { return nil }
                let r = exp(args[0])
                return r.isFinite ? r : nil
            case "pow":
                guard args.count == 2 else { return nil }
                let r = pow(args[0], args[1])
                return r.isFinite ? r : nil
            case "min":
                guard !args.isEmpty else { return nil }
                return args.min()
            case "max":
                guard !args.isEmpty else { return nil }
                return args.max()
            case "sum":
                guard !args.isEmpty else { return nil }
                return args.reduce(0.0, +)
            case "avg", "mean":
                guard !args.isEmpty else { return nil }
                return args.reduce(0.0, +) / Double(args.count)
            case "floor":
                guard args.count == 1 else { return nil }
                return floor(args[0])
            case "ceil":
                guard args.count == 1 else { return nil }
                return ceil(args[0])
            case "round":
                if args.count == 1 {
                    return args[0].rounded()
                } else if args.count == 2 {
                    let digits = args[1]
                    guard digits.rounded() == digits, digits >= 0, digits <= 10 else { return nil }
                    let factor = pow(10.0, digits)
                    return (args[0] * factor).rounded() / factor
                }
                return nil
            case "mod":
                guard args.count == 2, args[1] != 0 else { return nil }
                return args[0].truncatingRemainder(dividingBy: args[1])
            default:
                return nil
            }
        }

        private func snapTrigZero(_ v: Double) -> Double {
            abs(v) < 1e-14 ? 0.0 : v
        }
    }

    // MARK: - Formatting

    private static func formatNumber(_ value: Double) -> (raw: String, formatted: String) {
        if abs(value) < 1e-300 {
            return ("0", "0")
        }

        let absVal = abs(value)
        let roundedInt = value.rounded()
        if absVal < maxSafeExactInt && abs(value - roundedInt) <= 1e-12 * max(1.0, absVal) {
            let intVal = Int64(roundedInt)
            let raw = String(intVal)
            return (raw, addThousandsSeparators(to: raw))
        }

        if absVal >= 1e-6 && absVal < 1e15 {
            let sigText = String(format: "%.12g", locale: posixLocale, value)
            let plain: String
            if let dec = Decimal(string: sigText, locale: posixLocale) {
                plain = normalizePlainDecimal(NSDecimalNumber(decimal: dec).stringValue)
            } else {
                plain = sigText
            }
            return (plain, addThousandsSeparators(to: plain))
        }

        let sciRaw = cleanScientificString(String(format: "%.10g", locale: posixLocale, value))
        return (sciRaw, sciRaw)
    }

    private static func normalizePlainDecimal(_ str: String) -> String {
        guard str.contains(".") else { return str == "-0" ? "0" : str }
        var s = str
        while s.hasSuffix("0") {
            s.removeLast()
        }
        if s.hasSuffix(".") {
            s.removeLast()
        }
        return s == "-0" ? "0" : s
    }

    private static func cleanScientificString(_ str: String) -> String {
        guard let eIdx = str.firstIndex(where: { $0 == "e" || $0 == "E" }) else {
            return str
        }
        let mantissa = String(str[..<eIdx])
        let expPart = String(str[str.index(after: eIdx)...])
        guard let expInt = Int(expPart) else { return str }
        let sign = expInt >= 0 ? "+" : ""
        return "\(mantissa)e\(sign)\(expInt)"
    }

    private static func addThousandsSeparators(to numericString: String) -> String {
        guard !numericString.contains("e"), !numericString.contains("E") else {
            return numericString
        }
        let isNegative = numericString.hasPrefix("-")
        let unsigned = isNegative ? String(numericString.dropFirst()) : numericString
        let parts = unsigned.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        let intPart = String(parts[0])
        guard intPart.count > 3 else { return numericString }

        var grouped = ""
        grouped.reserveCapacity(intPart.count + intPart.count / 3)
        let count = intPart.count
        for (idx, ch) in intPart.enumerated() {
            if idx > 0 && (count - idx) % 3 == 0 {
                grouped.append(",")
            }
            grouped.append(ch)
        }

        let prefix = isNegative ? "-" : ""
        if parts.count == 2 {
            return "\(prefix)\(grouped).\(parts[1])"
        }
        return "\(prefix)\(grouped)"
    }

    private static func formatDisplayExpression(_ normalized: String, autoClosedParens: Int) -> String {
        var display = normalized
        if autoClosedParens > 0 {
            display += String(repeating: ")", count: autoClosedParens)
        }
        let prettyOps = display
            .replacingOccurrences(of: "**", with: "^")
            .replacingOccurrences(of: "*", with: " × ")
            .replacingOccurrences(of: "/", with: " ÷ ")
        return prettyOps
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
    }

    private static func buildSubtitleHint(
        value: Double,
        hasBaseLiteral: Bool,
        preferredBase: BaseKind?
    ) -> String {
        if hasBaseLiteral,
           value >= 0,
           value < maxSafeExactInt,
           value.rounded() == value {
            let intVal = UInt64(value.rounded())
            let hexStr = "0x" + String(intVal, radix: 16, uppercase: true)
            if intVal <= 0xFFFF {
                let binStr = "0b" + String(intVal, radix: 2)
                return "DEC \(intVal) · HEX \(hexStr) · BIN \(binStr)"
            }
            if preferredBase == .octal {
                let octStr = "0o" + String(intVal, radix: 8)
                return "DEC \(intVal) · HEX \(hexStr) · OCT \(octStr)"
            }
            return "DEC \(intVal) · HEX \(hexStr)"
        }
        return "计算结果 · ↩ 复制 · ⇧↩ 复制算式 · ⌘↩ 继续计算"
    }
}
