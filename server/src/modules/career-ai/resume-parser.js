import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../../config.js';
import { AppError } from '../../util.js';

export const MAX_RESUME_BYTES = 5 * 1024 * 1024;
export const MAX_RESUME_TEXT = 60000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const DOCX_SCRIPT = String.raw`
import base64, io, json, re, sys, zipfile, xml.etree.ElementTree as ET
data = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(data)) as z:
    xml = z.read('word/document.xml')
    rels_path = 'word/_rels/document.xml.rels'
    rels = ET.fromstring(z.read(rels_path)) if rels_path in z.namelist() else []
    external = {r.get('Id'): r.get('Target', '') for r in rels
                if r.get('TargetMode') == 'External' and r.get('Type', '').endswith('/hyperlink')}
    images = [entry for entry in z.infolist() if entry.filename.startswith('word/media/') and entry.file_size <= 250000
              and entry.filename.lower().endswith(('.jpg', '.jpeg', '.png'))]
    photo = None
    if len(images) == 1:
        raw = z.read(images[0])
        mime = 'image/png' if raw.startswith(b'\x89PNG\r\n\x1a\n') else 'image/jpeg' if raw.startswith(b'\xff\xd8\xff') else None
        if mime:
            photo = {'mime': mime, 'base64': base64.b64encode(raw).decode('ascii')}
root = ET.fromstring(xml)
ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
lines = []
links = []
for p in root.findall('.//w:p', ns):
    w = '{' + ns['w'] + '}'
    parts = []
    for run in p.findall('.//w:r', ns):
        for node in run:
            if node.tag == w + 't':
                parts.append(node.text or '')
            elif node.tag == w + 'tab':
                parts.append('\t')
            elif node.tag in (w + 'br', w + 'cr'):
                parts.append('\n')
    text = ''.join(parts)
    if text.strip():
        lines.append(text)
    if '链接' not in text or len(links) >= 24:
        continue
    field = ' '.join((t.text or '') for t in p.findall('.//w:instrText', ns))
    match = re.search(r'\bHYPERLINK\s+"(https?://[^"]+)"', field, re.I)
    urls = [match.group(1)] if match else []
    for link in p.findall('.//w:hyperlink', ns):
        urls.append(external.get(link.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'), ''))
    uri = next((u for u in urls if re.fullmatch(r'https?://[^\s<>"]{1,2000}', u, re.I)), None)
    if uri:
        links.append({'line': text.strip(), 'url': uri})
sys.stdout.write(json.dumps({'text': '\n'.join(lines), 'photo': photo, 'links': links}, ensure_ascii=False))
`;

const PDF_SCRIPT = String.raw`
import base64, io, json, re, sys
from pypdf import PdfReader
reader = PdfReader(io.BytesIO(sys.stdin.buffer.read()))
parts = []
photo, links = None, []
for index, page in enumerate(reader.pages):
    try:
        text = page.extract_text() or ''
    except Exception:
        text = ''
    if text.strip():
        parts.append(text)
    if index == 0:
        try:
            if len(page.images) == 1:
                image = page.images[0]
                w, h = image.image.size
                mime = 'image/jpeg' if image.data.startswith(b'\xff\xd8\xff') else 'image/png' if image.data.startswith(b'\x89PNG\r\n\x1a\n') else None
                if mime and 0.45 <= w / h < 0.95 and len(image.data) <= 250000:
                    photo = {'mime': mime, 'base64': base64.b64encode(image.data).decode('ascii')}
        except Exception:
            pass
    try:
        project_lines, in_projects = [], False
        for line in text.splitlines():
            if line.strip() == '项目经历':
                in_projects = True
            elif re.fullmatch(r'(?:荣誉\s*[&＆与及]\s*技能|技能|教育背景|教育经历|实习经历|其他经历|其他)', line.strip()):
                in_projects = False
            elif in_projects and re.search(r'链接\s+\d{1,2}/20\d{2}\s*$', line):
                project_lines.append(line.strip())
        by_y = {}
        for ref in page.get('/Annots', []):
            annotation = ref.get_object()
            action = annotation.get('/A') or {}
            url = str(action.get('/URI') or '')
            if not re.fullmatch(r'https?://[^\s<>"]{1,2000}', url, re.I):
                continue
            x0, y0, x1, y1 = map(float, annotation['/Rect'])
            y = round((y0 + y1) / 2)
            if y not in by_y or by_y[y][0] < x0:
                by_y[y] = (x0, url)
        if project_lines and len(project_lines) == len(by_y) and len(links) + len(project_lines) <= 24:
            links.extend({'line': line, 'url': by_y[y][1]} for line, y in zip(project_lines, sorted(by_y, reverse=True)))
    except Exception:
        pass
sys.stdout.write(json.dumps({'text': '\n\n'.join(parts), 'photo': photo, 'links': links}, ensure_ascii=False))
`;

const PDF_LAYOUT_SCRIPT = String.raw`
import io, json, re, sys
from pypdf import PdfReader
reader = PdfReader(io.BytesIO(sys.stdin.buffer.read()))
parts = []
for page in reader.pages:
    text = ''
    try:
        text = page.extract_text(extraction_mode='layout') or ''
    except TypeError:
        text = ''
    except Exception:
        text = ''
    if text.strip():
        lines = [re.sub(r' {3,}', ' ', line).rstrip() for line in text.splitlines()]
        parts.append('\n'.join(lines))
sys.stdout.write(json.dumps({'text': '\n\n'.join(parts)}, ensure_ascii=False))
`;

const COLLAPSED_SECTION_RE = /(?:教育背景|教育经历|实习经历|工作经历|项目经历|校园经历|研究经历|科研经历|实践经历|专业技能|荣誉)/;
const SCORE_SECTION_RE = /^(?:(?:\d{1,2}[.、\s]+|[■◆●▪►▸]\s*|【)?(?:基本信息|个人信息|教育背景|教育经历|工作经历|实习经历|项目经历|校园经历|研究经历|科研经历|实践经历|相关经历|社团经历|组织经历|专业背景|荣誉\s*[&＆与及]\s*技能|专业技能|技能证书|技能|证书|获奖经历|获奖|荣誉|语言能力|自我评价|求职意向|个人总结|其他经历|其他)】?(?:\s*(?:[/｜|·\-–—]\s*[A-Za-z][A-Za-z\s&/()-]{1,30}|[（(][A-Za-z\s&/-]{2,30}[）)]|\s+[A-Z][A-Za-z\s&/()-]{2,30}))?[：:]?)$/;
const SCORE_BOUNDARY_RE = /(?:^[·•●▪◦*-]\s*|^[①②③④⑤⑥⑦⑧⑨⑩]|(?:\d{1,2}\/20\d{2}|20\d{2}[./年-]\s*\d{1,2}))/;

function normalizeLayoutText(value) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/ {3,}/g, ' ').replace(/[ \t]+$/g, ''))
    .join('\n');
}

export function isCollapsedPdfText(text) {
  const cleaned = cleanText(text);
  if (cleaned.length < 200) return false;
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 6) return true;
  return lines.some((line) => line.length > 220 && COLLAPSED_SECTION_RE.test(line));
}

export function scoreResumeTextStructure(text) {
  const cleaned = cleanText(text);
  if (cleaned.length < 20) return -1;
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return -1;
  const maxLen = Math.max(...lines.map((line) => line.length));
  const headings = lines.filter((line) => SCORE_SECTION_RE.test(line)).length;
  const structured = lines.filter((line) => SCORE_BOUNDARY_RE.test(line)).length;
  const longPenalty = lines.filter((line) => line.length > 220).length * 25;
  return Math.min(lines.length, 80) + (maxLen <= 220 ? 35 : -20) - longPenalty
    + Math.min(headings, 8) * 15 + Math.min(structured, 25) * 4;
}

function runPdftotext(args, buffer, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.env.RESUME_PDFTOTEXT_BIN || 'pdftotext', args, {
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(null);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(null);
      }
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? stdout : null));
    child.stdin.on('error', () => {});
    child.stdin.end(buffer);
  });
}

async function extractPdfBestText(buffer, initialText) {
  const baseText = cleanText(initialText);
  if (baseText.length >= 80 && !isCollapsedPdfText(baseText)) return initialText;
  const [plainPdfText, layoutPdfText, pypdfLayout] = await Promise.allSettled([
    runPdftotext(['-', '-'], buffer),
    runPdftotext(['-layout', '-', '-'], buffer),
    runPython(PDF_LAYOUT_SCRIPT, buffer, 15000).then((raw) => JSON.parse(raw)?.text || '')
  ]);
  const candidates = [
    baseText,
    plainPdfText.status === 'fulfilled' ? cleanText(plainPdfText.value) : '',
    layoutPdfText.status === 'fulfilled' ? cleanText(normalizeLayoutText(layoutPdfText.value)) : '',
    pypdfLayout.status === 'fulfilled' ? cleanText(normalizeLayoutText(pypdfLayout.value)) : ''
  ].filter(Boolean);
  const minKeep = baseText.length < 80 ? Math.min(20, baseText.length) : Math.max(20, Math.floor(baseText.length * 0.5));
  let best = baseText;
  let bestScore = scoreResumeTextStructure(baseText);
  for (const candidate of candidates) {
    if (candidate.length < minKeep) continue;
    const score = scoreResumeTextStructure(candidate);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

const OCR_DATE_RANGE_RE = /(?:20\d{2}[./年-]\s*\d{1,2}|\d{1,2}\/20\d{2})\s*[-–—至~]\s*(?:20\d{2}[./年-]\s*\d{1,2}|\d{1,2}\/20\d{2}|至今|今|Present)|20\d{2}\s*[-–—至~]\s*(?:20\d{2}|至今|今|Present)/i;
const OCR_CONTACT_RE = /(@|1[3-9]\d{9}|电话|手机|邮箱|微信|基本信息|个人信息)/;
const OCR_BODY_SECTION_RE = /(?:教育背景|教育经历|个人技能|专业技能|荣誉\s*[&＆与及]\s*技能|工作经历|实习经历|项目经历|校园经历|科研经历)/;
const OCR_IDENTITY_HEADING_RE = /^(?:[■◆●▪►▸]?\s*)?(?:基本信息|个人信息|求职意向)(?:[：:\s]|$)/;
const CLEAN_NAME_LINE_RE = /^(?:[\p{Script=Han}]{2,5}|[A-Za-z][A-Za-z\s.-]{2,28})$/u;

export function needsVisionOcr(text) {
  const cleaned = cleanText(text);
  if (cleaned.length < 80) return true;
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return true;
  const top3 = lines.slice(0, 3);
  const topHasDate = top3.some((line) => OCR_DATE_RANGE_RE.test(line));
  const topHasContact = top3.some((line) => OCR_CONTACT_RE.test(line));
  const firstIsCleanName = CLEAN_NAME_LINE_RE.test(lines[0]) && !OCR_BODY_SECTION_RE.test(lines[0]);
  if (topHasDate && !topHasContact && !firstIsCleanName) return true;
  const firstBodyIdx = lines.findIndex((line) => OCR_BODY_SECTION_RE.test(line));
  const identityIdx = lines.findIndex((line) => OCR_IDENTITY_HEADING_RE.test(line));
  if (identityIdx >= 4 && firstBodyIdx >= 0 && firstBodyIdx < identityIdx) return true;
  const contactIdx = lines.findIndex((line) => /1[3-9]\d{9}|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(line));
  if (contactIdx >= 8 && firstBodyIdx >= 0 && firstBodyIdx < contactIdx && !firstIsCleanName) return true;
  return false;
}

function resolveVisionEndpoint() {
  const normalizeUrl = (raw) => {
    const base = String(raw || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
  };
  const jdUrl = normalizeUrl(process.env.JD_VISION_API_URL);
  const jdKey = String(process.env.JD_VISION_API_KEY || '').trim();
  if (jdUrl && jdKey) {
    const isOpenRouter = jdUrl.includes('openrouter.ai');
    return {
      url: jdUrl,
      key: jdKey,
      model: String(process.env.JD_VISION_MODEL || '').trim() || (isOpenRouter ? 'qwen/qwen3.6-flash' : 'qwen3.6-flash'),
      isOpenRouter
    };
  }
  const aiUrl = normalizeUrl(config.aiApiUrl || process.env.AI_API_URL);
  const aiKey = String(config.aiApiKey || process.env.AI_API_KEY || '').trim();
  if (aiUrl && aiKey && aiUrl.includes('openrouter.ai')) {
    return {
      url: aiUrl,
      key: aiKey,
      model: String(process.env.JD_VISION_MODEL || '').trim() || 'qwen/qwen3.6-flash',
      isOpenRouter: true
    };
  }
  return null;
}

function renderPdfToJpegs(buffer) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tounar-resume-ocr-'));
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };
    const pdfPath = path.join(dir, 'resume.pdf');
    const outPrefix = path.join(dir, 'page');
    try {
      fs.writeFileSync(pdfPath, buffer, { mode: 0o600 });
    } catch {
      cleanup();
      resolve([]);
      return;
    }
    const bin = process.env.RESUME_PDFTOPPM_BIN || 'pdftoppm';
    execFile(bin, ['-jpeg', '-r', '160', '-f', '1', '-l', '2', pdfPath, outPrefix], { timeout: 20000 }, (err) => {
      try {
        if (err) { resolve([]); return; }
        const files = fs.readdirSync(dir)
          .filter((name) => /^page-\d+\.jpe?g$/i.test(name))
          .sort()
          .slice(0, 2);
        const images = files.map((name) => {
          const data = fs.readFileSync(path.join(dir, name));
          return `data:image/jpeg;base64,${data.toString('base64')}`;
        });
        resolve(images);
      } catch {
        resolve([]);
      } finally {
        cleanup();
      }
    });
  });
}

function extractVisionContent(payload) {
  const raw = payload?.choices?.[0]?.message?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => (typeof part === 'string' ? part : (part?.text || ''))).join('');
  }
  return '';
}

const VISION_OCR_PROMPT = '请按人类自然视觉阅读顺序（先顶部姓名、求职意向与联系方式，再按完整分栏区块逐节）忠实转录图片中的全部简历文字。保留真实换行与项目符号（如 • ），只输出转录后的纯文本，不要 Markdown 代码块或任何解释。严禁编造、补全或遗漏任何信息。';

export async function extractPdfOrImageWithVision({ buffer, format, imageMime = 'image/jpeg', fetchImpl = null } = {}) {
  if (process.env.AGENT_FAKE_MODE === 'true' && !fetchImpl) return null;
  const endpoint = resolveVisionEndpoint();
  if (!endpoint) return null;
  const images = format === 'image'
    ? [`data:${imageMime};base64,${buffer.toString('base64')}`]
    : await renderPdfToJpegs(buffer);
  if (!images.length) return null;
  const requester = fetchImpl || fetch;
  const timeoutMs = Math.max(5000, Number(process.env.RESUME_VISION_TIMEOUT_MS) || 45000);
  try {
    const response = await requester(endpoint.url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.key}`,
        ...(endpoint.isOpenRouter ? {
          'HTTP-Referer': config.appBaseUrl || 'https://bangnili.theonlin.top',
          'X-Title': 'Tounar BangNiLi'
        } : {})
      },
      body: JSON.stringify({
        model: endpoint.model,
        temperature: 0.1,
        max_tokens: 4000,
        ...(endpoint.isOpenRouter ? { reasoning: { enabled: false } } : {}),
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: VISION_OCR_PROMPT },
            ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        }]
      })
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    const transcribed = cleanText(extractVisionContent(payload));
    return transcribed.length >= 20 ? transcribed : null;
  } catch {
    return null;
  }
}

function runPython(code, buffer, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(process.env.PYTHON_BIN || 'python3', ['-c', code], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      });
    } catch (err) {
      reject(new AppError(422, 'RESUME_PARSER_UNAVAILABLE', '本机没有可用的简历解析器', { details: { reason: err.message } }));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(reject, new AppError(422, 'RESUME_PARSE_TIMEOUT', '简历解析超时，请重试或改为粘贴文本'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(reject, new AppError(422, 'RESUME_TOO_LARGE', '简历提取内容过大，请精简后重试'));
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8').slice(0, 4000); });
    child.on('error', (err) => {
      finish(reject, new AppError(422, 'RESUME_PARSER_UNAVAILABLE', '本机没有可用的简历解析器', {
        details: { reason: err.code === 'ENOENT' ? '未找到 python3' : err.message }
      }));
    });
    child.on('close', (code) => {
      if (code === 0) finish(resolve, stdout);
      else {
        const pdfMissing = /No module named ['"]pypdf['"]/.test(stderr);
        finish(reject, new AppError(422, pdfMissing ? 'RESUME_PDF_UNSUPPORTED' : 'RESUME_PARSE_FAILED',
          pdfMissing ? '当前环境缺少 PDF 解析组件（pypdf）。可粘贴简历文本，或安装 pypdf 后重试。'
            : '无法从文件中提取简历文本，请检查文件是否损坏，或粘贴文本后重试。',
          { details: { parser: 'python3', code: String(code) } }));
      }
    });
    child.stdin.on('error', () => { /* child may exit before stdin is consumed */ });
    child.stdin.end(buffer);
  });
}

function decodeText(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16?.();
    return swapped.toString('utf16le');
  }
  return buffer.toString('utf8');
}

function cleanText(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function isPngBuffer(buffer) {
  return buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
}

function isJpegBuffer(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

export async function extractResumeText({ filename = 'resume', mime = '', buffer, visionFetch = null }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new AppError(400, 'VALIDATION_ERROR', '简历文件为空');
  if (buffer.length > MAX_RESUME_BYTES) throw new AppError(413, 'RESUME_TOO_LARGE', '简历文件不能超过 5 MB');
  const ext = path.extname(String(filename || '')).toLowerCase();
  const normalizedMime = String(mime || '').toLowerCase();
  let format;
  let text = '';
  let photo = null;
  let links = [];
  if (ext === '.pdf' || normalizedMime === 'application/pdf' || buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new AppError(422, 'RESUME_PARSE_FAILED', '文件不是有效的 PDF');
    format = 'pdf';
    ({ text, photo, links } = JSON.parse(await runPython(PDF_SCRIPT, buffer)));
    text = await extractPdfBestText(buffer, text);
    const cleanedPdf = cleanText(text);
    if (cleanedPdf.length < 80 || needsVisionOcr(cleanedPdf)) {
      const ocrText = await extractPdfOrImageWithVision({ buffer, format: 'pdf', fetchImpl: visionFetch });
      if (ocrText && (cleanedPdf.length < 80 || ocrText.length >= Math.max(40, Math.floor(cleanedPdf.length * 0.5)))) {
        text = ocrText;
      }
    }
  } else if (ext === '.docx' || normalizedMime.includes('officedocument.wordprocessingml.document')) {
    if (buffer.subarray(0, 2).toString('latin1') !== 'PK') throw new AppError(422, 'RESUME_PARSE_FAILED', '文件不是有效的 DOCX');
    format = 'docx';
    ({ text, photo, links } = JSON.parse(await runPython(DOCX_SCRIPT, buffer)));
  } else if (['.png', '.jpg', '.jpeg'].includes(ext)
    || normalizedMime === 'image/png' || normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg'
    || isPngBuffer(buffer) || isJpegBuffer(buffer)) {
    const isPng = isPngBuffer(buffer);
    const isJpeg = isJpegBuffer(buffer);
    if (!isPng && !isJpeg) throw new AppError(422, 'RESUME_PARSE_FAILED', '文件不是有效的 PNG 或 JPG 图片');
    if ((ext === '.png' || normalizedMime === 'image/png') && !isPng) {
      throw new AppError(422, 'RESUME_PARSE_FAILED', '文件不是有效的 PNG 图片');
    }
    if ((['.jpg', '.jpeg'].includes(ext) || normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') && !isJpeg) {
      throw new AppError(422, 'RESUME_PARSE_FAILED', '文件不是有效的 JPG 图片');
    }
    format = 'image';
    const imageMime = isPng ? 'image/png' : 'image/jpeg';
    const ocrText = await extractPdfOrImageWithVision({ buffer, format: 'image', imageMime, fetchImpl: visionFetch });
    if (!ocrText) {
      throw new AppError(422, 'RESUME_OCR_UNAVAILABLE', '当前无法识别图片简历（未配置视觉识别或识别失败），请改传 PDF/DOCX 或直接粘贴简历文本');
    }
    text = ocrText;
  } else if (['.txt', '.md', '.markdown', ''].includes(ext) || normalizedMime.startsWith('text/')) {
    format = 'text';
    text = decodeText(buffer);
  } else {
    throw new AppError(415, 'RESUME_UNSUPPORTED', '支持 PDF、DOCX、图片（PNG/JPG）和粘贴文本；请转换格式或直接粘贴简历文本');
  }
  text = cleanText(text);
  if (text.length < 20) throw new AppError(422, 'RESUME_TEXT_TOO_SHORT', '没有提取到足够的简历文本，请改用粘贴文本或检查文件');
  const truncated = text.length > MAX_RESUME_TEXT;
  return { text: text.slice(0, MAX_RESUME_TEXT), format, truncated, photo, links };
}
