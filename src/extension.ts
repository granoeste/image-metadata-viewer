import * as vscode from 'vscode';
import * as path from 'path';
import { readPngMetadata, readPngSize } from './pngReader';
import { parseSDParameters } from './metadataParser';
import { parseComfyUIPrompt } from './comfyuiParser';
import { readExifData } from './exifReader';
import { readMp4Metadata, extractComfyUIFromMp4Tags, ComfyUIRawData, Mp4Metadata } from './mp4Reader';
import { readJsonMetadata, JsonMetadata } from './jsonMetadataReader';
import {
  getSDWebviewContent, getComfyUIWebviewContent, getExifWebviewContent, getVideoWebviewContent, getNoMetadataHtml,
} from './webviewContent';

const SUPPORTED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.mp4', '.json']);
const JPEG_EXTENSIONS = new Set(['.jpg', '.jpeg']);
const VIDEO_EXTENSIONS = new Set(['.mp4']);
/** ComfyUI の workflow / prompt を含みうる形式 */
const COMFYUI_EXTENSIONS = new Set(['.png', '.mp4']);
const WORKFLOW_CONVERTED_NOTE =
  'UI 形式の workflow から解析しました（API 形式への変換は推定のため、API Prompt の表示・エクスポートはありません）。';

let currentPanel: vscode.WebviewPanel | undefined;

/** パネルに表示中の ComfyUI メタデータ（エクスポート用） */
let currentComfyUI: { uri: vscode.Uri; rawPrompt: string; rawWorkflow: string } | undefined;

type ExportKind = 'workflow' | 'api';

/**
 * JSON 文字列を整形する（パース不可ならそのまま返す）。
 */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/**
 * ComfyUI の workflow (UI 形式) または prompt (API 形式) を JSON ファイルとして保存する。
 */
async function exportComfyUIJson(
  imageUri: vscode.Uri,
  kind: ExportKind,
  rawPrompt: string,
  rawWorkflow: string,
): Promise<void> {
  const content = kind === 'workflow' ? rawWorkflow : rawPrompt;
  if (!content) {
    vscode.window.showWarningMessage(
      kind === 'workflow'
        ? 'This file does not contain a ComfyUI workflow.'
        : 'This file does not contain a ComfyUI API prompt.',
    );
    return;
  }

  const baseName = path.basename(imageUri.fsPath, path.extname(imageUri.fsPath));
  const suffix = kind === 'workflow' ? '.workflow.json' : '.api.json';
  const defaultUri = vscode.Uri.file(path.join(path.dirname(imageUri.fsPath), baseName + suffix));

  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { 'JSON': ['json'] },
    saveLabel: kind === 'workflow' ? 'Export Workflow' : 'Export API Prompt',
    title: kind === 'workflow' ? 'Export ComfyUI Workflow' : 'Export ComfyUI API Prompt',
  });
  if (!target) { return; }

  try {
    await vscode.workspace.fs.writeFile(target, Buffer.from(prettyJson(content) + '\n', 'utf-8'));
    const action = await vscode.window.showInformationMessage(
      `Exported: ${path.basename(target.fsPath)}`,
      'Open',
    );
    if (action === 'Open') {
      await vscode.window.showTextDocument(target);
    }
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to export: ${err.message}`);
  }
}

/** パネルタイトル（長いファイル名は省略） */
function panelTitle(prefix: string, fileName: string): string {
  return `${prefix}: ${fileName.length > 40 ? fileName.substring(0, 37) + '...' : fileName}`;
}

/**
 * PNG (tEXt) / MP4 (comment タグ) から ComfyUI の prompt / workflow を読む。
 */
async function readComfyUIRaw(uri: vscode.Uri): Promise<ComfyUIRawData> {
  if (VIDEO_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase())) {
    const { tags } = await readMp4Metadata(uri.fsPath);
    return extractComfyUIFromMp4Tags(tags);
  }
  const chunks = await readPngMetadata(uri.fsPath);
  return { rawPrompt: chunks.get('prompt') || '', rawWorkflow: chunks.get('workflow') || '' };
}

function getImageUriFromTab(tab: vscode.Tab | undefined): vscode.Uri | undefined {
  if (!tab?.input) { return undefined; }
  const uri: vscode.Uri | undefined = (tab.input as any).uri;
  if (uri && SUPPORTED_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase())) {
    return uri;
  }
  return undefined;
}

/** パネルに反映する表示内容 */
interface PanelView {
  title: string;
  html: string;
  /** ComfyUI メタデータ（エクスポート用） */
  comfyUI?: { rawPrompt: string; rawWorkflow: string };
}

/** updatePanel の呼び出し番号（古い読み込み結果で新しい表示を上書きしない） */
let updateSeq = 0;

/**
 * JSON（ComfyUI API / UI 形式、画像から書き出したエクスポート形式）の表示内容。
 * 判別できない JSON は undefined。
 */
function buildJsonView(webview: vscode.Webview, uri: vscode.Uri, fileName: string, json: JsonMetadata): PanelView | undefined {
  if (json.kind === 'export') {
    const { tool, positivePrompt, negativePrompt, settings, raw } = json;
    const badge = tool || 'JSON';
    return {
      title: panelTitle(badge, fileName),
      html: getSDWebviewContent(webview, uri, { positivePrompt, negativePrompt, settings, raw }, { badge, preview: 'none' }),
    };
  }
  if (json.kind === 'comfyui') {
    const parsed = parseComfyUIPrompt(json.rawPrompt, json.rawWorkflow);
    // UI 形式から変換した prompt は推定なので、API Prompt としては表示・エクスポートしない
    const isConverted = json.format === 'workflow';
    const metadata = isConverted ? { ...parsed, rawPrompt: '' } : parsed;
    return {
      title: panelTitle('ComfyUI', fileName),
      html: getComfyUIWebviewContent(webview, uri, metadata, {
        preview: 'none',
        note: isConverted ? WORKFLOW_CONVERTED_NOTE : undefined,
      }),
      comfyUI: { rawPrompt: metadata.rawPrompt, rawWorkflow: metadata.rawWorkflow },
    };
  }
  return undefined;
}

/** ファイルを読んで表示内容を作る（PNG: SD / ComfyUI、JSON、MP4、JPEG: EXIF） */
async function buildPanelView(
  webview: vscode.Webview,
  uri: vscode.Uri,
  json: JsonMetadata | undefined,
): Promise<PanelView> {
  const ext = path.extname(uri.fsPath).toLowerCase();
  const fileName = path.basename(uri.fsPath);

  // PNG → SD metadata or ComfyUI metadata
  if (ext === '.png') {
    const chunks = await readPngMetadata(uri.fsPath);

    // A1111-style SD metadata
    const raw = chunks.get('parameters');
    if (raw) {
      return { title: panelTitle('SD', fileName), html: getSDWebviewContent(webview, uri, parseSDParameters(raw)) };
    }

    // ComfyUI metadata
    const rawPrompt = chunks.get('prompt') || '';
    const rawWorkflow = chunks.get('workflow') || '';
    if (rawPrompt || rawWorkflow) {
      const imageSize = await readPngSize(uri.fsPath).catch(() => undefined);
      const metadata = parseComfyUIPrompt(rawPrompt, rawWorkflow, imageSize);
      return {
        title: panelTitle('ComfyUI', fileName),
        html: getComfyUIWebviewContent(webview, uri, metadata),
        comfyUI: { rawPrompt, rawWorkflow },
      };
    }
  }

  // JSON → ComfyUI / エクスポート形式
  const jsonView = json ? buildJsonView(webview, uri, fileName, json) : undefined;
  if (jsonView) {
    return jsonView;
  }

  // MP4 → ComfyUI metadata (comment タグ) or 映像情報のみ
  if (VIDEO_EXTENSIONS.has(ext)) {
    // 書き込み途中・破損ファイルはタブ切り替えのたびにエラー通知せず、プレビューのみ表示する
    const mp4: Mp4Metadata = await readMp4Metadata(uri.fsPath).catch(() => ({ tags: new Map<string, string>() }));
    const { rawPrompt, rawWorkflow } = extractComfyUIFromMp4Tags(mp4.tags);
    if (rawPrompt || rawWorkflow) {
      const { width, height } = mp4.video ?? {};
      const videoSize = width && height ? { width, height } : undefined;
      const metadata = parseComfyUIPrompt(rawPrompt, rawWorkflow, videoSize);
      return {
        title: panelTitle('ComfyUI', fileName),
        html: getComfyUIWebviewContent(webview, uri, metadata, { video: mp4.video }),
        comfyUI: { rawPrompt, rawWorkflow },
      };
    }
    return { title: panelTitle('Video', fileName), html: getVideoWebviewContent(webview, uri, mp4) };
  }

  // JPEG → EXIF
  if (JPEG_EXTENSIONS.has(ext)) {
    const exif = await readExifData(uri.fsPath);
    if (exif && Object.keys(exif).length > 0) {
      return { title: panelTitle('EXIF', fileName), html: getExifWebviewContent(webview, uri, exif) };
    }
  }

  // No metadata found
  return { title: panelTitle('Info', fileName), html: getNoMetadataHtml() };
}

/**
 * @param fromTab タブ切り替えによる更新か（判別できない JSON では表示を変えない）
 */
async function updatePanel(uri: vscode.Uri, fromTab = false): Promise<void> {
  if (!currentPanel) { return; }
  const seq = ++updateSeq;
  const isLatest = () => seq === updateSeq && currentPanel !== undefined;

  try {
    // JSON は 1 回だけ読み、判別結果を表示にも使う
    const json = path.extname(uri.fsPath).toLowerCase() === '.json'
      ? await readJsonMetadata(uri.fsPath)
      : undefined;
    // package.json のような無関係な JSON のタブでは、パネルの表示をそのままにする
    if (json?.kind === 'none' && fromTab) { return; }
    if (!isLatest()) { return; }

    const view = await buildPanelView(currentPanel.webview, uri, json);
    if (!isLatest() || !currentPanel) { return; }

    currentPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.dirname(uri.fsPath))],
    };
    currentComfyUI = view.comfyUI ? { uri, ...view.comfyUI } : undefined;
    currentPanel.title = view.title;
    currentPanel.webview.html = view.html;
  } catch (err: any) {
    if (isLatest()) {
      vscode.window.showErrorMessage(`Failed to read metadata: ${err.message}`);
    }
  }
}

export function activate(context: vscode.ExtensionContext) {
  const command = vscode.commands.registerCommand('imageMetadata.show', async (uri?: vscode.Uri) => {
    // Resolve URI: from context menu, editor title, or active tab
    if (!uri) {
      uri = getImageUriFromTab(vscode.window.tabGroups.activeTabGroup.activeTab);
    }

    if (!uri) {
      vscode.window.showWarningMessage('No supported image or video file selected.');
      return;
    }

    const ext = path.extname(uri.fsPath).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) {
      vscode.window.showWarningMessage('Unsupported file type. Supported: PNG, JPG, JPEG, MP4, JSON.');
      return;
    }

    // Reuse existing panel or create a new one
    if (currentPanel) {
      currentPanel.reveal(vscode.ViewColumn.Beside, true);
    } else {
      currentPanel = vscode.window.createWebviewPanel(
        'imageMetadata',
        'Image Metadata',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.file(path.dirname(uri.fsPath))],
        }
      );

      currentPanel.webview.onDidReceiveMessage((message) => {
        if (message.type === 'info') {
          vscode.window.showInformationMessage(message.text);
        } else if (message.type === 'copy') {
          vscode.env.clipboard.writeText(message.text).then(() => {
            vscode.window.showInformationMessage('Copied to clipboard!');
          });
        } else if (message.type === 'export') {
          if (currentComfyUI && (message.kind === 'workflow' || message.kind === 'api')) {
            const { uri: imgUri, rawPrompt, rawWorkflow } = currentComfyUI;
            exportComfyUIJson(imgUri, message.kind, rawPrompt, rawWorkflow);
          }
        }
      });

      currentPanel.onDidDispose(() => {
        currentPanel = undefined;
        currentComfyUI = undefined;
      });
    }

    await updatePanel(uri);
  });

  // Export ComfyUI workflow directly (Explorer context menu / editor title / command palette)
  const exportCommand = vscode.commands.registerCommand('imageMetadata.exportComfyUIWorkflow', async (uri?: vscode.Uri) => {
    if (!uri) {
      uri = getImageUriFromTab(vscode.window.tabGroups.activeTabGroup.activeTab);
    }
    if (!uri || !COMFYUI_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase())) {
      vscode.window.showWarningMessage('Select a PNG image or MP4 video generated by ComfyUI.');
      return;
    }

    let raw: ComfyUIRawData;
    try {
      raw = await readComfyUIRaw(uri);
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to read metadata: ${err.message}`);
      return;
    }
    const { rawPrompt, rawWorkflow } = raw;
    if (!rawPrompt && !rawWorkflow) {
      vscode.window.showWarningMessage('No ComfyUI workflow found in this file.');
      return;
    }

    let kind: ExportKind = rawWorkflow ? 'workflow' : 'api';
    if (rawPrompt && rawWorkflow) {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'Workflow (UI format)', description: 'ComfyUI にドラッグ＆ドロップで読み込み', exportKind: 'workflow' as ExportKind },
          { label: 'API Prompt (API format)', description: 'ComfyUI /prompt API 用', exportKind: 'api' as ExportKind },
        ],
        { placeHolder: 'Select export format' },
      );
      if (!picked) { return; }
      kind = picked.exportKind;
    }
    await exportComfyUIJson(uri, kind, rawPrompt, rawWorkflow);
  });

  // Auto-sync: update panel when active tab changes to a supported image
  const tabChangeListener = vscode.window.tabGroups.onDidChangeTabGroups(async () => {
    if (!currentPanel) { return; }
    const uri = getImageUriFromTab(vscode.window.tabGroups.activeTabGroup.activeTab);
    if (uri) {
      await updatePanel(uri, true);
    }
  });

  // Also listen to active editor changes (covers switching between already-open tabs)
  const editorChangeListener = vscode.window.onDidChangeActiveTextEditor(async () => {
    if (!currentPanel) { return; }
    const uri = getImageUriFromTab(vscode.window.tabGroups.activeTabGroup.activeTab);
    if (uri) {
      await updatePanel(uri, true);
    }
  });

  context.subscriptions.push(command, exportCommand, tabChangeListener, editorChangeListener);
}

export function deactivate() {}
