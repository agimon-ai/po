import type { PoNativeTheme } from '@agimon-ai/po-theme';

import assets from '../../../generated/richAssets.json';
import type { McpAppHostConfig } from '../../../scripts/mcpAppHost';
import { mediaDataUri } from './isolatedContent';

const POLICY =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; worker-src 'none'";

/** Escape HTML parser delimiters, not JavaScript, in trusted inline code and serialized values. */
export function scriptValue(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
}
function script(source: string): string {
  return `<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`;
}
function document(body: string, code: string, theme: PoNativeTheme): string {
  const colors = theme.colors;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;background:${colors.panel};color:${colors.text};font-family:sans-serif}button,input{font:inherit;color:inherit;background:${colors.bg};border:1px solid ${colors.border};border-radius:8px;min-height:44px;padding:0 12px}button:disabled{opacity:.4}nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px}img,video,canvas{max-width:100%}audio,video{width:100%}#status{padding:12px}#page{overflow:auto}canvas{display:block;margin:auto}</style></head><body>${body}${script(code)}</body></html>`;
}

/** Trusted shell only. No lease, transport or credentials belong in this config. */
export function mcpAppHostDocument(config: McpAppHostConfig): string {
  // The shell admits declared remote resources. Shared relay and App CSPs narrow these permissions.
  const policy =
    "default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; media-src blob: https:; font-src data: https:; connect-src https: wss:; frame-src about: https:; worker-src 'none'";
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}</style></head><body>${script(`window.poMcpConfig=${scriptValue(config)};document.currentScript.remove();`)}${script(assets.mcpAppHost)}</body></html>`;
}

export function terminalDocument(session: string, theme: PoNativeTheme): string {
  return document(
    `<style>${assets.xtermCss}</style><div id="terminal" style="height:100%;background:${theme.colors.deep}"></div>`,
    `${assets.xterm}\nconst terminal = new Terminal({convertEol:false,scrollback:2000,fontSize:12,theme:${scriptValue({ background: theme.colors.deep, foreground: theme.colors.text, cursor: theme.colors.selected })}});terminal.open(document.getElementById('terminal'));const fit=()=>{const box=document.getElementById('terminal');terminal.resize(Math.max(2,Math.floor(box.clientWidth/7.3)),Math.max(2,Math.floor(box.clientHeight/15)));};fit();window.addEventListener('resize',fit);terminal.onData(text=>{if(text.length>0&&text.length<=4096)window.ReactNativeWebView.postMessage(JSON.stringify({type:'input',session:${scriptValue(session)},text}));});window.poTerminal={reset:()=>terminal.reset(),write:(chunk,id)=>terminal.write(Uint8Array.from(atob(chunk),c=>c.charCodeAt(0)),()=>{if(Number.isSafeInteger(id))window.ReactNativeWebView.postMessage(JSON.stringify({type:'written',session:${scriptValue(session)},id}));}),focus:()=>terminal.focus()};`,
    theme,
  );
}

/** Bytes are validated before interpolation; no file path, title, URL or native bridge enters this document. */
export function mediaDocument(mimeType: string, data: string, theme: PoNativeTheme): string {
  const uri = mediaDataUri(mimeType, data);
  if (mimeType !== 'application/pdf') {
    const tag = mimeType.startsWith('image/') ? 'img' : mimeType.startsWith('audio/') ? 'audio' : 'video';
    return document(
      `<${tag} src="${uri}" ${tag === 'img' ? 'alt="Media preview"' : 'controls playsinline preload="metadata"'}></${tag}><p id="status" role="status"></p>`,
      `(()=>{const media=document.querySelector('${tag}');media.addEventListener('error',()=>document.getElementById('status').textContent='This media could not be decoded.');})();`,
      theme,
    );
  }
  return document(
    '<nav aria-label="Document pages"><button id="previous" disabled>Previous</button><span id="count">Loading PDF…</span><button id="next" disabled>Next</button><button id="zoomOut" disabled aria-label="Zoom out">−</button><button id="zoomIn" disabled aria-label="Zoom in">+</button></nav><p id="status" role="status"></p><div id="page"><canvas aria-label="PDF page"></canvas></div>',
    `${assets.pdf}\n(async()=>{const status=document.getElementById('status');try{const pdf=await pdfjsLib.getDocument({data:Uint8Array.from(atob(${scriptValue(data)}),c=>c.charCodeAt(0)),isEvalSupported:false,enableScripting:false,useWasm:false,useWorkerFetch:false,disableFontFace:true,stopAtErrors:true}).promise;let number=1,zoom=1,busy=false;const previous=document.getElementById('previous'),next=document.getElementById('next'),zoomOut=document.getElementById('zoomOut'),zoomIn=document.getElementById('zoomIn');async function render(){if(busy)return;busy=true;previous.disabled=next.disabled=zoomOut.disabled=zoomIn.disabled=true;try{const page=await pdf.getPage(number);const natural=page.getViewport({scale:1});const scale=Math.min(3,Math.max(.1,(window.innerWidth-24)/natural.width*zoom));const viewport=page.getViewport({scale});if(viewport.width*viewport.height>16000000)throw new Error('PDF page exceeds the local canvas limit.');const canvas=document.querySelector('canvas');canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);await page.render({canvasContext:canvas.getContext('2d'),viewport,annotationMode:0}).promise;document.getElementById('count').textContent=number+' / '+pdf.numPages;page.cleanup();}catch(error){status.textContent=error.message||'This PDF could not be rendered.';}finally{busy=false;previous.disabled=number<=1;next.disabled=number>=pdf.numPages;zoomOut.disabled=zoom<=.5;zoomIn.disabled=zoom>=2;}}previous.onclick=()=>{if(!busy&&number>1){number--;void render();}};next.onclick=()=>{if(!busy&&number<pdf.numPages){number++;void render();}};zoomOut.onclick=()=>{if(!busy){zoom=Math.max(.5,zoom-.25);void render();}};zoomIn.onclick=()=>{if(!busy){zoom=Math.min(2,zoom+.25);void render();}};await render();}catch(error){status.textContent=error.message||'This PDF could not be opened.';}})();`,
    theme,
  );
}
