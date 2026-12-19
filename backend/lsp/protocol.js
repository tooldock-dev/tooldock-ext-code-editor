'use strict';
/**
 * 共用 LSP JSON-RPC 資料結構轉換工具（Java jdt.ls 與通用多語言 LSP 共用）。
 */
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

const fileToUri = (file) => pathToFileURL(path.resolve(file)).href;

function uriToFile(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  try { return fileURLToPath(uri); } catch { return null; }
}

const posToLsp = (line, col = 1) => ({
  line: Math.max(0, (Number(line) || 1) - 1),
  character: Math.max(0, (Number(col) || 1) - 1),
});

function rangeFromLsp(r) {
  if (!r || !r.start || !r.end) return { line: 1, col: 1, endLine: 1, endCol: 1 };
  return {
    line: (Number(r.start.line) || 0) + 1,
    col: (Number(r.start.character) || 0) + 1,
    endLine: (Number(r.end.line) || 0) + 1,
    endCol: (Number(r.end.character) || 0) + 1,
  };
}

function normalizeLocations(res) {
  if (!res) return [];
  const arr = Array.isArray(res) ? res : [res];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    // LocationLink 或 Location
    const uri = item.targetUri || item.uri;
    if (!uri) continue;
    const range = item.targetSelectionRange || item.targetRange || item.range;
    out.push({ uri, file: uriToFile(uri), ...rangeFromLsp(range) });
  }
  return out;
}

function normalizeHover(res) {
  if (!res || res.contents == null) return null;
  const toText = (c) => {
    if (typeof c === 'string') return c;
    if (c && typeof c === 'object') {
      if (typeof c.value === 'string') {
        return c.language ? `\`\`\`${c.language}\n${c.value}\n\`\`\`` : c.value;
      }
    }
    return '';
  };
  const contents = res.contents;
  let text = '';
  let markdown = false;
  if (typeof contents === 'string') {
    text = contents;
  } else if (Array.isArray(contents)) {
    text = contents.map(toText).filter(Boolean).join('\n\n');
    markdown = contents.some((c) => c && typeof c === 'object' && c.language);
  } else if (typeof contents === 'object') {
    text = toText(contents);
    markdown = contents.kind === 'markdown' || !!contents.language;
  }
  text = text.trim();
  if (!text) return null;
  return { text, markdown, range: res.range ? rangeFromLsp(res.range) : null };
}

/** 移除 LSP snippet 占位符，並回傳展開文字與最終游標偏移量（$0 或最後一個占位符） */
function stripSnippet(raw) {
  const s = String(raw || '');
  let out = '';
  let cursorOffset = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && '$}\\'.includes(s[i + 1])) {
      out += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === '$') {
      // $0, $1, ...
      const mNum = /^\$(\d+)/.exec(s.slice(i));
      if (mNum) {
        if (mNum[1] === '0') cursorOffset = out.length;
        i += mNum[0].length;
        continue;
      }
      // ${1:default} or ${1|a,b,c|} or ${0}
      if (s[i + 1] === '{') {
        let depth = 1;
        let j = i + 2;
        while (j < s.length && depth > 0) {
          if (s[j] === '\\' && j + 1 < s.length) { j += 2; continue; }
          if (s[j] === '{') depth++;
          else if (s[j] === '}') depth--;
          j++;
        }
        const inner = s.slice(i + 2, j - 1);
        const mChoice = /^\d+\|([^|]+)\|/.exec(inner);
        const mDef = /^(\d+):([\s\S]*)$/.exec(inner);
        const mPlain = /^(\d+)$/.exec(inner);
        if (mChoice) {
          const first = mChoice[1].split(',')[0].replace(/\\([,|\\])/g, '$1');
          out += first;
        } else if (mDef) {
          const sub = stripSnippet(mDef[2]);
          if (mDef[1] === '0' && cursorOffset === null) cursorOffset = out.length;
          out += sub.text;
        } else if (mPlain && mPlain[1] === '0') {
          cursorOffset = out.length;
        }
        i = j;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { text: out, cursorOffset: cursorOffset === null ? out.length : cursorOffset };
}

const COMPLETION_KIND_MAP = {
  1: '文字', 2: '方法', 3: '函式', 4: '建構子', 5: '欄位',
  6: '變數', 7: '類別', 8: '介面', 9: '模組', 10: '屬性',
  11: '單位', 12: '值', 13: '列舉', 14: '關鍵字', 15: '片段',
  16: '色彩', 17: '檔案', 18: '參考', 19: '資料夾', 20: '列舉值',
  21: '常數', 22: '結構', 23: '事件', 24: '運算子', 25: '型別參數',
};

function normalizeCompletionItem(item) {
  const isSnippet = item.insertTextFormat === 2;
  const rawInsert = item.textEdit
    ? item.textEdit.newText
    : (item.insertText !== undefined ? item.insertText : item.label);
  const stripped = isSnippet ? stripSnippet(rawInsert) : { text: String(rawInsert || ''), cursorOffset: String(rawInsert || '').length };
  const teRange = item.textEdit && (item.textEdit.range || item.textEdit.replace || item.textEdit.insert);
  const additionalTextEdits = Array.isArray(item.additionalTextEdits)
    ? item.additionalTextEdits.map((e) => ({ ...rangeFromLsp(e.range), newText: String(e.newText || '') }))
    : [];
  return {
    label: String(item.label || ''),
    kind: COMPLETION_KIND_MAP[item.kind] || '',
    kindNum: item.kind || 0,
    detail: String(item.detail || ''),
    documentation: item.documentation
      ? (typeof item.documentation === 'string' ? item.documentation : String(item.documentation.value || ''))
      : '',
    insertText: stripped.text,
    cursorOffset: stripped.cursorOffset,
    sortText: String(item.sortText || item.label || ''),
    filterText: String(item.filterText || item.label || ''),
    textEdit: teRange ? { ...rangeFromLsp(teRange), newText: stripped.text } : null,
    additionalTextEdits,
    raw: item,
  };
}

function normalizeCompletions(res, limit = 150) {
  if (!res) return { isIncomplete: false, items: [] };
  const isIncomplete = !Array.isArray(res) && !!res.isIncomplete;
  const rawList = Array.isArray(res) ? res : (Array.isArray(res.items) ? res.items : []);
  const sorted = [...rawList].sort((a, b) => {
    const sa = String(a.sortText || a.label || '');
    const sb = String(b.sortText || b.label || '');
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
  return {
    isIncomplete,
    items: sorted.slice(0, limit).map(normalizeCompletionItem),
  };
}

const DIAG_SEV = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

function normalizeDiagnostics(diags, defaultSource = 'lsp') {
  if (!Array.isArray(diags)) return [];
  return diags.map((d) => ({
    ...rangeFromLsp(d.range),
    severity: DIAG_SEV[d.severity] || 'info',
    message: String(d.message || ''),
    code: d.code !== undefined ? String(d.code) : '',
    source: d.source ? String(d.source) : defaultSource,
    raw: d,
  }));
}

function normalizeWorkspaceEdit(edit) {
  const filesMap = new Map();
  const renames = [];
  if (!edit || typeof edit !== 'object') return { files: [], renames };

  const pushEdits = (uri, edits) => {
    if (!uri || !Array.isArray(edits) || !edits.length) return;
    let entry = filesMap.get(uri);
    if (!entry) {
      entry = { uri, file: uriToFile(uri), edits: [] };
      filesMap.set(uri, entry);
    }
    for (const e of edits) {
      entry.edits.push({ ...rangeFromLsp(e.range), newText: String(e.newText || '') });
    }
  };

  if (Array.isArray(edit.documentChanges)) {
    for (const dc of edit.documentChanges) {
      if (!dc || typeof dc !== 'object') continue;
      if (dc.kind === 'rename' && dc.oldUri && dc.newUri) {
        renames.push({
          oldUri: dc.oldUri,
          newUri: dc.newUri,
          oldFile: uriToFile(dc.oldUri),
          newFile: uriToFile(dc.newUri),
        });
      } else if (dc.textDocument && dc.textDocument.uri && Array.isArray(dc.edits)) {
        pushEdits(dc.textDocument.uri, dc.edits);
      }
    }
  } else if (edit.changes && typeof edit.changes === 'object') {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      pushEdits(uri, edits);
    }
  }

  return { files: [...filesMap.values()], renames };
}

/**
 * 將 1-based 的編輯清單套用到字串（自動偵測 CRLF / LF，由後往前套用避免位移）。
 */
function applyTextEditsToString(text, edits) {
  if (!Array.isArray(edits) || !edits.length) return text;
  const src = String(text);
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const offsetOf = (line, col) => {
    const li = Math.max(0, Math.min(lineStarts.length - 1, (Number(line) || 1) - 1));
    const start = lineStarts[li];
    const nextStart = li + 1 < lineStarts.length ? lineStarts[li + 1] : src.length;
    let lineEnd = nextStart;
    if (lineEnd > start && src.charCodeAt(lineEnd - 1) === 10) lineEnd--;
    if (lineEnd > start && src.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    return Math.max(start, Math.min(endClamp(lineEnd, start), start + Math.max(0, (Number(col) || 1) - 1)));
  };
  const endClamp = (lineEnd, start) => Math.max(start, lineEnd);

  const sorted = [...edits].sort((a, b) => (
    (b.endLine - a.endLine)
    || (b.endCol - a.endCol)
    || (b.line - a.line)
    || (b.col - a.col)
  ));
  let out = src;
  for (const e of sorted) {
    const from = offsetOf(e.line, e.col);
    const to = offsetOf(e.endLine, e.endCol);
    out = out.slice(0, from) + String(e.newText || '') + out.slice(Math.max(from, to));
  }
  return out;
}

const SYMBOL_KIND_MAP = {
  1: '檔案', 2: '模組', 3: '套件', 4: '套件', 5: '類別', 6: '方法',
  7: '屬性', 8: '欄位', 9: '建構子', 10: '列舉', 11: '介面', 12: '函式',
  13: '變數', 14: '常數', 22: '列舉值', 23: '結構', 26: '型別參數',
};

function normalizeSymbolItem(s) {
  const loc = s.location || {};
  const uri = loc.uri || s.uri || '';
  const r = rangeFromLsp(loc.range || s.selectionRange || s.range);
  return {
    name: String(s.name || ''),
    kind: SYMBOL_KIND_MAP[s.kind] || '符號',
    owner: String(s.containerName || ''),
    uri,
    file: uriToFile(uri),
    ...r,
  };
}

function normalizeSignatureHelp(res) {
  if (!res || !Array.isArray(res.signatures) || !res.signatures.length) return null;
  const docText = (d) => (!d ? '' : typeof d === 'string' ? d : String(d.value || ''));
  return {
    activeSignature: Number(res.activeSignature) || 0,
    activeParameter: Number(res.activeParameter) || 0,
    signatures: res.signatures.map((s) => ({
      label: String(s.label || ''),
      documentation: docText(s.documentation),
      activeParameter: s.activeParameter !== undefined ? Number(s.activeParameter) : undefined,
      parameters: Array.isArray(s.parameters)
        ? s.parameters.map((p) => ({
          label: p.label,
          documentation: docText(p.documentation),
        }))
        : [],
    })),
  };
}

function normalizeTextEdits(res) {
  if (!Array.isArray(res)) return [];
  return res.map((e) => ({ ...rangeFromLsp(e.range), newText: String(e.newText || '') }));
}

function normalizeCallHierarchyItem(item) {
  if (!item) return null;
  const r = rangeFromLsp(item.selectionRange || item.range);
  return {
    name: String(item.name || ''),
    kind: SYMBOL_KIND_MAP[item.kind] || '方法',
    detail: String(item.detail || ''),
    uri: item.uri,
    file: uriToFile(item.uri),
    ...r,
    raw: item,
  };
}

module.exports = {
  fileToUri,
  uriToFile,
  posToLsp,
  rangeFromLsp,
  normalizeLocations,
  normalizeHover,
  stripSnippet,
  normalizeCompletionItem,
  normalizeCompletions,
  normalizeDiagnostics,
  normalizeWorkspaceEdit,
  applyTextEditsToString,
  normalizeSymbolItem,
  normalizeSignatureHelp,
  normalizeTextEdits,
  normalizeCallHierarchyItem,
  COMPLETION_KIND_MAP,
  SYMBOL_KIND_MAP,
  DIAG_SEV,
};
