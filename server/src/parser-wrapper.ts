/* --------------------------------------------------------------------------------------------
 * Parser wrapper for Tailslide WASM module to provide diagnostics
 * ------------------------------------------------------------------------------------------ */
import type { Diagnostic } from 'vscode-languageserver/node';
import { Position, DiagnosticSeverity } from 'vscode-languageserver/node';
import path from 'path';

// Lazy-load the WASM module - it will be initialized once
// Supports format: ERROR:: (line, col)-(endLine, endCol): [code] message
let errorCollector: { startLine: number; startCharacter: number; endLine: number; endCharacter: number; message: string; code: string }[] = [];

// Lazy-load the WASM module - it will be initialized once
let parserModule: any = null;

/**
 * Initialize the Tailslide WASM parser module
 */
export async function initParser(): Promise<void> {
    if (parserModule) return;

    // Use require for CommonJS compatibility - parser is in server/src/parser/
    // Note: when running from server/out/, the path resolves to server/src/parser/
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const TailslideModuleExport = require('../src/parser/tailslide.js');

    // Create a print handler function
    const printHandler = (msg: string) => {
        // Parse error format: ERROR:: (line, col)-(endLine, endCol): [code] message
        const diagnosticRegex = /(ERROR|WARN)::\s*\((\d+),(\d+)\)-\((\d+),(\d+)\):\s*\[(\w+)\]\s*(.+)$/;
        const errorMatch = msg.match(diagnosticRegex);
        if (errorMatch) {
            errorCollector.push({
                startLine: parseInt(errorMatch[2], 10) - 1, // Convert to 0-based
                startCharacter: parseInt(errorMatch[3], 10) - 1, // Convert to 0-based
                endLine: parseInt(errorMatch[4], 10) - 1, // Convert to 0-based
                endCharacter: parseInt(errorMatch[5], 10) - 1, // Convert to 0-based
                code: errorMatch[6],
                message: errorMatch[7]
            });
        }
    };

    // Determine the exact export format Emscripten used
    if (typeof TailslideModuleExport === 'function') {
        parserModule = await TailslideModuleExport({
            locateFile: (p: string) => path.join(__dirname, '../src/parser', p),
            noInitialRun: true,
            print: printHandler,
            printErr: printHandler
        });
    } else if (TailslideModuleExport.default && typeof TailslideModuleExport.default === 'function') {
        parserModule = await TailslideModuleExport.default({
            locateFile: (p: string) => path.join(__dirname, '../src/parser', p),
            noInitialRun: true,
            print: printHandler,
            printErr: printHandler
        });
    } else if (TailslideModuleExport.Module && typeof TailslideModuleExport.Module === 'function') {
        parserModule = await TailslideModuleExport.Module({
            locateFile: (p: string) => path.join(__dirname, '../src/parser', p),
            noInitialRun: true,
            print: printHandler,
            printErr: printHandler
        });
    } else {
        throw new TypeError("Could not find an executable Emscripten factory function in the exports.");
    }
}

/**
 * Replaces preprocessor directive lines with empty lines so the Tailslide parser
 * (which does not understand Firestorm/LSL preprocessor syntax) won't error on them.
 * Line numbers are preserved so diagnostic positions stay accurate.
 */
function stripPreprocessorDirectives(text: string): string {
    const preprocessorLineRe = /^\s*#(define|include|if|ifdef|ifndef|elif|else|endif|undef|pragma|warning|error)\b/;
    const lines = text.split('\n');
    let inMultiLineDefine = false;
    const result = lines.map(line => {
        // A multi-line #define continuation ends when the line does NOT end with backslash
        const trimmed = line.trimEnd();
        if (inMultiLineDefine) {
            if (!trimmed.endsWith('\\')) {
                inMultiLineDefine = false;
            }
            return '';
        }
        if (preprocessorLineRe.test(line)) {
            // If this line ends with backslash it continues onto the next line(s)
            if (trimmed.endsWith('\\')) {
                inMultiLineDefine = true;
            }
            return '';
        }
        return line;
    });
    return result.join('\n');
}

import { scanDocumentForVariables, scanDocumentForUserFunctions, scanDocumentForStates } from './scanner';
import { LSLType } from './lslTypes';

/**
 * Replaces Firestorm lazy list indexing syntax (e.g. `myList[2]`) with
 * space-padded text so that the Tailslide parser — which does not understand
 * this Firestorm preprocessor extension — won't report syntax errors for the
 * `[` token or produce cascading parse errors on the same line.
 *
 * The replacement preserves the original character count (by padding with
 * spaces), so line/column offsets in any remaining diagnostics still match
 * the original source positions.
 */
function transformLazyListSyntax(text: string, listVariableNames: Set<string>): string {
    if (listVariableNames.size === 0) return text;
    let result = text;
    for (const name of listVariableNames) {
        // Match: listVar [ index ]  (whitespace around brackets is optional)
        const re = new RegExp(`\\b${escapeRegExp(name)}\\s*\\[([^\\]]*)\\]`, 'g');
        result = result.replace(re, (match) => {
            return name + ' '.repeat(match.length - name.length);
        });
    }
    return result;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns the set of global variable names declared in a document (i.e. outside
 * of any function or event handler).
 */
function findGlobalVariableNames(text: string, documentUri?: string, includePaths: string[] = []): Set<string> {
    const names = new Set<string>();
    if (!documentUri) return names;

    const variables = scanDocumentForVariables(text, documentUri, undefined, includePaths);
    Object.values(variables).forEach((v) => {
        if (v.isGlobal && !v.isPreprocessor) {
            names.add(v.name);
        }
    });
    return names;
}

/**
 * Returns true if the identifier at (line, character) is immediately preceded
 * by the `state` keyword (e.g. `state dead;`).
 */
function isStateTransitionAt(lines: string[], line: number, character: number): boolean {
    const currentLine = lines[line];
    if (currentLine === undefined) return false;

    const before = currentLine.slice(0, character).replace(/\/\*.*?\*\//g, ' ');
    if (/\bstate\s+$/.test(before)) {
        return true;
    }
    if (before.trim() === '') {
        for (let i = line - 1; i >= 0; i--) {
            const prev = lines[i].replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, ' ').trimEnd();
            if (prev === '') continue;
            return /\bstate$/.test(prev);
        }
    }
    return false;
}

/** Matches a leading `if` / `while` condition, returning the text inside the parens. */
function extractConditionAt(lines: string[], line: number, character: number): string | null {
    const text = lines[line];
    if (text === undefined) return null;

    // Find the `(` that opens the condition, searching backwards from the
    // reported position (Tailslide anchors these diagnostics at the condition,
    // not at the keyword).
    let open = -1;
    for (let i = Math.min(character, text.length - 1); i >= 0; i--) {
        if (text[i] === '(') { open = i; break; }
        if (text[i] === ';') return null;
    }
    if (open === -1) return null;

    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')') {
            depth--;
            if (depth === 0) return text.substring(open + 1, i);
        }
    }
    return null;
}

/**
 * Returns true if the condition reported at the given position references any of
 * the given global variable names.
 *
 * Tailslide's flow analysis only considers assignments within the current
 * function, so a global that is written from an event handler (or from a
 * different user function) is still treated as holding its initializer value.
 * That makes `if (someGlobal)` look statically decidable, producing
 * false-positive E20012/E20013 "condition is always true/false" diagnostics.
 */
function conditionUsesGlobalVariable(
    lines: string[],
    line: number,
    character: number,
    globalVariableNames: Set<string>
): boolean {
    if (globalVariableNames.size === 0) return false;

    const condition = extractConditionAt(lines, line, character);
    if (condition === null || condition.trim() === '') return false;

    for (const name of globalVariableNames) {
        if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(condition)) return true;
    }
    return false;
}

/**
 * Returns a set of 0-based line numbers that fall inside switch/case blocks.
 *
 * Tailslide's LSL grammar does not fully support the standard LSL switch/case
 * syntax (e.g. the `{` after `switch (expr)`, the `case N:` integer labels,
 * `default:`, `break;`, and the closing `}`). These produce false-positive
 * E10020 (and E10006 for `break`) errors that should be suppressed.
 *
 * The function scans for `switch` statements and uses brace-counting to
 * identify the full switch block, including nested case blocks.
 */
function findSwitchCaseLines(text: string): Set<number> {
    const switchLines = new Set<number>();
    const lines = text.split('\n');

    let i = 0;
    while (i < lines.length) {
        if (!/\bswitch\s*\(/.test(lines[i])) {
            i++;
            continue;
        }

        // Find the opening { of the switch block (first { on or after this line)
        let braceDepth = 0;
        let foundOpenBrace = false;
        let startLine = -1;

        for (let j = i; j < lines.length; j++) {
            const line = lines[j];
            for (let k = 0; k < line.length; k++) {
                const ch = line[k];
                if (ch === '{') {
                    if (!foundOpenBrace) {
                        foundOpenBrace = true;
                        startLine = j;
                    }
                    braceDepth++;
                } else if (ch === '}') {
                    braceDepth--;
                    if (foundOpenBrace && braceDepth === 0) {
                        for (let m = startLine; m <= j; m++) {
                            switchLines.add(m);
                        }
                        i = j;
                        break;
                    }
                }
            }
            if (foundOpenBrace && braceDepth === 0) break;
        }
        i++;
    }

    return switchLines;
}

/**
 * Parse LSL code and return diagnostics.
 *
 * @param text - The LSL source code to parse.
 * @param documentUri - Optional URI of the document (used for variable scanning).
 * @param builtinIdentifiers - Optional set of built-in LSL identifiers (functions,
 *   constants, events, types, keywords) from lsl_definitions.yaml. Used to suppress
 *   E10006 "undeclared" errors for built-in items that Tailslide may not recognize
 *   due to being outdated.
 */
export async function parseLSL(text: string, documentUri?: string, builtinIdentifiers?: Set<string>, includePaths: string[] = []): Promise<Diagnostic[]> {
    if (!parserModule) {
        await initParser();
    }

    if (!parserModule) {
        return [];
    }

    // Clear the collector for this run
    errorCollector = [];

    const diagnostics: Diagnostic[] = [];

    // Collect all #define names and included symbols to ignore undeclared errors (E10006) for them
    const preprocessorDefines = new Set<string>();
    // Collect names of `list` variables to support Firestorm's lazy list indexing syntax
    // (e.g. myList[2] = "c"), which Tailslide does not understand and reports as E10020.
    const listVariableNames = new Set<string>();
    const lines = text.split('\n');
    lines.forEach((line) => {
        const trimmedLine = line.trim();
        if (trimmedLine.startsWith('#define')) {
            const afterDefine = trimmedLine.substring(7).trim();
            const defineNameMatch = afterDefine.match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
            if (defineNameMatch) {
                preprocessorDefines.add(defineNameMatch[1]);
            }
        }
    });

    const includedStates = new Set<string>();
    if (documentUri) {
        const includedVars = scanDocumentForVariables(text, documentUri, undefined, includePaths);
        Object.values(includedVars).forEach((v) => {
            preprocessorDefines.add(v.name);
            if (v.type === LSLType.List) {
                listVariableNames.add(v.name);
            }
        });
        const includedFuncs = scanDocumentForUserFunctions(text, documentUri, undefined, includePaths);
        Object.keys(includedFuncs).forEach((fn) => {
            preprocessorDefines.add(fn);
        });
        const states = scanDocumentForStates(text, documentUri, undefined, includePaths);
        Object.values(states).forEach((s) => {
            if (s.isIncluded) {
                includedStates.add(s.name);
            }
        });
    }

    // Identify switch/case blocks where Tailslide's limited grammar produces
    // false-positive E10020 errors (it doesn't fully understand LSL switch syntax).
    const switchCaseLines = findSwitchCaseLines(text);
    // Global variable names, whose `if` tests Tailslide may report
    // false-positive E20013 errors for.
    const globalVariableNames = findGlobalVariableNames(text, documentUri, includePaths);

    try {
        // Strip preprocessor directive lines before parsing — Tailslide does not understand
        // Firestorm/LSL preprocessor directives (#define, #include, #if, etc.).
        // Replace them with empty lines to preserve line numbers for accurate diagnostics.
        let parseText = stripPreprocessorDirectives(text);
        // Transform Firestorm's lazy list indexing syntax (listVar[index]) into
        // space-padded text so Tailslide doesn't report E10020 syntax errors for
        // the '[' token, nor produce cascading errors on the same line.
        parseText = transformLazyListSyntax(parseText, listVariableNames);
        // Write content to Emscripten virtual filesystem
        parserModule.FS.writeFile('/diagnostic.lsl', parseText);
        parserModule.callMain(['diagnostic.lsl']);
    } catch (e: unknown) {
        // ExitStatus exceptions are expected for normal parser exit
        const error = e as { name?: string };
        if (error.name !== 'ExitStatus' && error.name !== 'exit') {
            console.error('Parser error:', e);
        }
    }

    // Convert to LSP diagnostics
    // Ignore E20009
    for (const error of errorCollector) {
        if (error.code === 'E20009') continue;
        if (error.code === 'E10006') {
            // E10006 message format: `identifier' is undeclared.
            const undeclaredMatch = error.message.match(/^`([^']+)' is undeclared/);
            if (undeclaredMatch) {
                const identifierName = undeclaredMatch[1];
                if (preprocessorDefines.has(identifierName)) {
                    continue;
                }
                if (includedStates.has(identifierName) && isStateTransitionAt(lines, error.startLine, error.startCharacter)) {
                    continue;
                }
                // Built-in LSL items (functions, constants, events, types, keywords)
                // from lsl_definitions.yaml may be reported as undeclared by Tailslide
                // if the bundled Tailslide version is outdated. Suppress these errors
                // since the identifier is a known built-in.
                if (builtinIdentifiers && builtinIdentifiers.has(identifierName)) {
                    continue;
                }
                // `break` is a valid LSL keyword inside switch/case blocks, but
                // Tailslide doesn't recognize it as a keyword and reports it as
                // undeclared. Suppress these false positives inside switch blocks.
                if (identifierName === 'break' && switchCaseLines.has(error.startLine)) {
                    continue;
                }
            }
        }
        if (error.code === 'E10020' && error.message.includes("unexpected '['")) {
            // Safety net: if Tailslide still reports an unexpected '[' and the
            // identifier immediately before it is a declared `list` variable
            // (Firestorm lazy list indexing syntax), suppress the diagnostic.
            const line = lines[error.startLine];
            if (line !== undefined) {
                const before = line.slice(0, error.startCharacter);
                const idMatch = before.match(/([a-zA-Z_][a-zA-Z0-9_]*)\s*$/);
                if (idMatch && listVariableNames.has(idMatch[1])) {
                    continue;
                }
            }
        }
        if (error.code === 'E10020' && switchCaseLines.has(error.startLine)) {
            // Tailslide's grammar doesn't fully understand standard LSL switch/case
            // syntax, producing false-positive E10020 errors for the block's `{`,
            // `case N:` labels, `default:`, and closing `}`. Suppress all E10020
            // errors inside switch blocks.
            continue;
        }
        if (error.code === 'E10002' && /^Invalid operator: list =/.test(error.message)) {
            // Suppresses type-mismatch errors introduced by the lazy-list
            // transformation: listVar[index] = value  →  listVar    = value
            // which Tailslide correctly flags as "list = <type>". The original
            // line still contains the lazy-list pattern (listVar[) so we can
            // identify these as transformation side-effects.
            const line = lines[error.startLine];
            if (line !== undefined && Array.from(listVariableNames).some(name =>
                new RegExp(`\\b${escapeRegExp(name)}\\s*\\[`).test(line)
            )) {
                continue;
            }
        }
        if (
            ['E20012', 'E20013'].includes(error.code) &&
            conditionUsesGlobalVariable(lines, error.startLine, error.startCharacter, globalVariableNames)
        ) {
            // Tailslide's flow analysis doesn't account for globals being assigned
            // inside event handlers or other user functions, so conditions that
            // reference a global look statically decidable. Drop the diagnostic.
            continue;
        }
        if (['E20007', 'E20012', 'E20013'].includes(error.code)) {
            diagnostics.push({
                severity: DiagnosticSeverity.Warning,
                range: {
                    start: Position.create(error.startLine, error.startCharacter),
                    end: Position.create(error.endLine, error.endCharacter)
                },
                message: error.message,
                code: error.code,
                source: 'vscode-lsl'
            });
        } else {
            diagnostics.push({
                severity: DiagnosticSeverity.Error,
                range: {
                    start: Position.create(error.startLine, error.startCharacter),
                    end: Position.create(error.endLine, error.endCharacter)
                },
                message: error.message,
                code: error.code,
                source: 'vscode-lsl'
            });
        }
    }

    return diagnostics;
}
