import './pdf-lib.bundle.js';
import * as pdfjs from './pdf.min.mjs';

const vendor = new URL('./', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor + 'pdf.worker.min.mjs';
const $ = id => document.getElementById(id);
const PDFLib = globalThis.PDFLib;
const { PDFDocument, degrees } = PDFLib;
const state = {
  pages: [], current: 0, mode: 'select', selection: null, zoom: 'fit',
  view: null, renderNumber: 0, loadKind: 'open', pendingImage: null, draft: null, busy: false
};
const modeInfo = {
  select: ['Selección','Selecciona una edición para moverla. Arrastra las esquinas de las imágenes para cambiar su tamaño. Supr elimina la imagen seleccionada.'],
  replace: ['Editar texto','Haz clic en un texto para editarlo o en un espacio vacío para escribir. Enter agrega un renglón; Ctrl+Enter confirma. Mayús + clic selecciona una palabra.'],
  text: ['Texto','Haz clic en cualquier espacio para escribir. Enter agrega una línea; Ctrl+Enter confirma; Esc cancela.'],
  highlight: ['Resaltar','Arrastra sobre el área que deseas resaltar.'],
  whiteout: ['Cubrir','Arrastra para cubrir un área con blanco. Esto no es una censura segura.'],
  image: ['Imagen o firma','Haz clic para colocar la imagen. Luego arrastra sus esquinas para ampliar o reducir.']
};
let renderTask, toastTimer, gesture, inlineEditor=null, inlineRequest=0, signDrawing = false, signHasInk = false;
const page = () => state.pages[state.current];
const selected = () => page()?.ops.find(op => op.id === state.selection);
const uid = () => crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
const clamp = (n,a,b) => Math.min(b, Math.max(a,n));
const normAngle = n => ((n % 360) + 360) % 360;

const undoStack=[],redoStack=[],sessionSources=new Set(),HISTORY_LIMIT=50;
function captureHistory(){
  return {pages:state.pages.map(p=>({page:p,rotation:p.rotation,ops:p.ops.map(op=>({...op}))})),currentId:page()?.id||null,current:state.current,selection:state.selection,mode:state.mode,zoom:state.zoom};
}
function updateHistoryControls(){
  if($('undoBtn'))$('undoBtn').disabled=state.busy||!undoStack.length;
  if($('redoBtn'))$('redoBtn').disabled=state.busy||!redoStack.length;
}
function recordUndo(label,before=captureHistory()){
  undoStack.push({label,before});if(undoStack.length>HISTORY_LIMIT)undoStack.shift();
  redoStack.length=0;updateHistoryControls();
}
function clearHistory(){undoStack.length=0;redoStack.length=0;updateHistoryControls();}
async function restoreHistory(snapshot){
  const previous=page(),rotation=previous?.rotation,previousView=state.view;
  // Page objects and source references stay alive; editable ops are cloned again
  // so future actions cannot mutate the frozen snapshot.
  state.pages=snapshot.pages.map(entry=>{
    const p=entry.page;p.rotation=entry.rotation;p.ops=entry.ops.map(op=>({...op}));p.flowPreview=null;return p;
  });
  const index=state.pages.findIndex(p=>p.id===snapshot.currentId);
  state.current=index>=0?index:clamp(snapshot.current||0,0,Math.max(0,state.pages.length-1));
  state.pendingImage=null;state.draft=null;gesture=null;inlineRequest++;
  const reuse=!!(page()&&previous?.id===page().id&&rotation===page().rotation&&previousView?.id===page().id);
  if(!reuse)state.view=null;
  const mode=['replace','text','select'].includes(snapshot.mode)?snapshot.mode:'select';
  setMode(mode);state.selection=page()?.ops.some(op=>op.id===snapshot.selection)?snapshot.selection:null;
  refreshControls();
  if(!page()){
    state.view=null;$('pageList').replaceChildren();
    for(const id of ['pdfCanvas','editCanvas']){$(id).width=1;$(id).height=1;}
  }else{
    // Keep the same scroll and zoom for single-page edits; re-render if the
    // restored page or its rotation changed.
    if(reuse)drawOverlay();else await renderPage();
    void refreshThumbs();
  }
}
async function historyAction(redo=false){
  if(state.busy||gesture)return false;
  // Clicking an undo button first commits the inline field; keyboard Ctrl+Z
  // inside an inline text field is still handled by the browser.
  finishInline(true);
  const from=redo?redoStack:undoStack,to=redo?undoStack:redoStack;
  if(!from.length){toast(redo?'No hay cambios para rehacer.':'No hay cambios para deshacer.');return false;}
  const entry=from.pop(),current=captureHistory();
  to.push({label:entry.label,before:current});if(to.length>HISTORY_LIMIT)to.shift();
  clearExportResult();busy(true);
  try{
    await restoreHistory(entry.before);
    const message=(redo?'Rehecho: ':'Deshecho: ')+entry.label;
    status(message);toast(message);return true;
  }finally{busy(false);refreshControls();}
}
function handleHistoryKey(event){
  if(event.defaultPrevented||event.altKey||(!event.ctrlKey&&!event.metaKey)||state.busy||gesture||inlineEditor)return;
  const key=String(event.key||'').toLowerCase();
  if(key!=='z'&&key!=='y')return;
  const focus=event.target;
  if(focus?.isContentEditable||focus?.closest?.('input,textarea,select,[contenteditable="true"]')||/^(INPUT|TEXTAREA|SELECT)$/i.test(focus?.tagName||'')||document.querySelector?.('dialog[open]'))return;
  event.preventDefault();void historyAction(key==='y'||event.shiftKey);
}


function toast(message) {
  $('toast').textContent=message;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer=setTimeout(()=> $('toast').classList.add('hidden'),4600);
}
function status(message) {$('status').textContent=message;}
function busy(value) {
  state.busy=value;updateHistoryControls();
  for(const id of ['exportBtn','extractBtn','printBtn','openBtn','appendBtn','newDoc','blankBtn']) $(id).disabled=value || (['exportBtn','extractBtn','printBtn'].includes(id)&&!page());
}
function refreshControls() {
  const count=state.pages.length, exists=count>0;
  $('welcome').classList.toggle('hidden',exists);
  $('workspace').classList.toggle('hidden',!exists);
  $('docTitle').textContent=exists ? (new Set(state.pages.map(p=>p.source.id)).size>1?'Documento combinado':page().source.name) : 'Sin documento abierto';
  $('pageCount').textContent=count;
  $('pageLabel').textContent=exists ? (state.current+1)+' / '+count : '0 / 0';
  $('prevPage').disabled=$('moveUp').disabled=state.current===0;
  $('nextPage').disabled=$('moveDown').disabled=state.current>=count-1;
  $('deletePage').disabled=$('rotateBtn').disabled=!exists;
  for (const id of ['exportBtn','extractBtn','printBtn']) $(id).disabled=!exists||state.busy;
  updateProperties();updateHistoryControls();
}
function setMode(mode) {
  finishInline(true);inlineRequest++;
  state.mode=mode;
  state.selection=null;
  state.draft=null;
  for(const btn of document.querySelectorAll('[data-mode]')) btn.classList.toggle('active',btn.dataset.mode===mode);
  $('imageBtn').classList.toggle('active',mode==='image');
  $('modeTag').textContent=modeInfo[mode][0];
  $('modeHelp').textContent=modeInfo[mode][1];
  $('editCanvas').style.cursor=({select:'default',text:'text',replace:'text',highlight:'crosshair',whiteout:'crosshair',image:'copy'})[mode];
  status(modeInfo[mode][1]);
  updateProperties(); drawOverlay();
}
function chooseFile(kind) {state.loadKind=kind;$('fileInput').value='';$('fileInput').click();}
async function loadSource(bytes,name) {
  // Load both representations before admitting a file, so unsupported encryption fails early.
  const libDoc=await PDFDocument.load(bytes);
  const loading=pdfjs.getDocument({
    data:bytes.slice(), cMapUrl:vendor, cMapPacked:true,
    standardFontDataUrl:vendor+'standard_fonts/', wasmUrl:vendor+'wasm/',
    iccUrl:vendor+'iccs/', isEvalSupported:false, enableXfa:false, fontExtraProperties:true
  });
  const doc=await loading.promise;
  return {id:uid(),name,doc,libDoc};
}
function sourcePages(source) {return Array.from({length:source.doc.numPages},(_,index)=>({id:uid(),source,index,rotation:0,ops:[]}));}
async function addFiles(files,kind) {
  if(state.busy||!files.length)return;
  if(kind==='open'&&page()&&!confirm('¿Abrir un nuevo documento? Se descartarán los cambios de la sesión actual.'))return;
  busy(true); status('Abriendo PDF…');
  const additions=[],failures=[];
  try{
    for(const file of files){
      try{
        const source=await loadSource(new Uint8Array(await file.arrayBuffer()),file.name);
        additions.push(...sourcePages(source));
      }catch(err){console.error(err);failures.push(file.name);}
    }
    if(!additions.length){toast('No se pudo abrir el PDF. Verifica que no esté protegido o dañado.');return;}
    clearExportResult();
    if(kind==='open'){
      await releaseSources();
      state.pages=additions;state.current=0;state.zoom='fit';
    }else{
      finishInline(true);recordUndo('Agregar PDF');
      const start=state.pages.length;
      state.pages.push(...additions);state.current=start;
    }
    for(const p of additions)sessionSources.add(p.source);
    state.selection=null;state.view=null;setMode('select');refreshControls();
    await refreshThumbs();await renderPage();
    if(failures.length)toast('No se abrieron: '+failures.join(', '));
    else toast(additions.length+' página(s) cargada(s).');
  }finally{busy(false);refreshControls();}
}
async function releaseSources(){
  clearExportResult();
  finishInline(false);inlineRequest++;
  if(renderTask){try{renderTask.cancel()}catch{}}
  state.renderNumber++;
  state.view=null;
  const sources=new Set([...sessionSources,...state.pages.map(p=>p.source)]);
  for(const entry of [...undoStack,...redoStack])for(const p of entry.before.pages)sources.add(p.page.source);
  clearHistory();sessionSources.clear();
  await Promise.allSettled([...sources].map(s=>s.doc.destroy()));
}
async function clearDocument() {
  if(state.busy)return;
  if(page()&&!confirm('¿Cerrar el documento y descartar todos los cambios de esta sesión?'))return;
  await releaseSources();state.pages=[];state.current=0;state.selection=null;state.pendingImage=null;state.draft=null;state.zoom='fit';state.view=null;
  $('pageList').replaceChildren();
  for(const id of ['pdfCanvas','editCanvas']){$(id).width=1;$(id).height=1;}
  refreshControls();
}
async function addBlank(){
  if(state.busy)return;
  busy(true);
  try{
    const doc=await PDFDocument.create();
    doc.addPage([595.28,841.89]);
    const source=await loadSource(await doc.save(),'Página en blanco.pdf');
    finishInline(true);recordUndo('Agregar página en blanco');clearExportResult();sessionSources.add(source);state.pages.splice(state.current+1,0,...sourcePages(source));state.current++;
    state.selection=null;refreshControls();await refreshThumbs();await renderPage();
  }catch(e){console.error(e);toast('No se pudo agregar la página.');}
  finally{busy(false);}
}
async function getView(p,zoom=1) {
  const pdfPage=await p.source.doc.getPage(p.index+1);
  const base=pdfPage.getViewport({scale:1,rotation:pdfPage.rotate});
  const view=pdfPage.getViewport({scale:zoom,rotation:normAngle(pdfPage.rotate+p.rotation)});
  return {pdfPage,base,view};
}
function mapPoint(from,to,x,y) {
  const pdf=from.convertToPdfPoint(x,y);
  return to.convertToViewportPoint(pdf[0],pdf[1]);
}
function setMap(ctx,base,view,ratio=1){
  const o=mapPoint(base,view,0,0),x=mapPoint(base,view,1,0),y=mapPoint(base,view,0,1);
  ctx.setTransform((x[0]-o[0])*ratio,(x[1]-o[1])*ratio,(y[0]-o[0])*ratio,(y[1]-o[1])*ratio,o[0]*ratio,o[1]*ratio);
}
function canvasSize(canvas,view,ratio){
  canvas.width=Math.ceil(view.width*ratio);canvas.height=Math.ceil(view.height*ratio);
  canvas.style.width=view.width+'px';canvas.style.height=view.height+'px';
}
async function renderPage(){
  finishInline(true);inlineRequest++;
  if(!page())return;
  const num=++state.renderNumber,p=page();state.view=null;
  if(renderTask){try{renderTask.cancel()}catch{}try{await renderTask.promise}catch{}}
  try{
    const initial=await getView(p);
    if(num!==state.renderNumber)return;
    const atFit=clamp(($('scrollArea').clientWidth-44)/initial.view.width,.25,2.5);
    const zoom=state.zoom==='fit'?atFit:state.zoom;
    const view=initial.pdfPage.getViewport({scale:zoom,rotation:normAngle(initial.pdfPage.rotate+p.rotation)});
    const ratio=Math.max(.5,Math.min(window.devicePixelRatio||1,2,4500/Math.max(view.width,view.height)));
    const canvas=$('pdfCanvas'),overlay=$('editCanvas');
    canvasSize(canvas,view,ratio);canvasSize(overlay,view,ratio);
    $('paper').style.width=view.width+'px';$('paper').style.height=view.height+'px';
    $('zoomLabel').textContent=Math.round(zoom*100)+'%';
    renderTask=initial.pdfPage.render({canvas,viewport:view,transform:[ratio,0,0,ratio,0,0]});
    await renderTask.promise;
    if(num!==state.renderNumber)return;
    state.view={...initial,view,ratio,zoom,id:p.id};drawOverlay();updateProperties();
    $('scrollArea').scrollTop=0;
    status(modeInfo[state.mode][1]);
  }catch(err){if(err?.name!=='RenderingCancelledException'&&num===state.renderNumber){console.error(err);toast('No se pudo visualizar esta página.');}}
}
let thumbGeneration=0;
async function refreshThumbs(){
  const version=++thumbGeneration;
  $('pageList').replaceChildren();
  const jobs=state.pages.map((p,index)=>{
    const btn=document.createElement('button');btn.className='thumb'+(index===state.current?' selected':'');btn.setAttribute('aria-label','Ir a página '+(index+1));
    btn.dataset.pageId=p.id;const canvas=document.createElement('canvas');canvas.width=100;canvas.height=140;
    const label=document.createElement('span');label.textContent='Página '+(index+1);
    btn.append(canvas,label);btn.addEventListener('click',()=>goto(index));$('pageList').append(btn);
    return {p,canvas};
  });
  // Render serially so large PDFs do not create dozens of simultaneous rendering jobs.
  async function run(){
    for(const {p,canvas} of jobs){
      if(version!==thumbGeneration)return;
      try{
        let {pdfPage,base,view}=await getView(p);
        if(version!==thumbGeneration)return;
        const scale=Math.min(136/view.width,174/view.height);
        view=pdfPage.getViewport({scale,rotation:normAngle(pdfPage.rotate+p.rotation)});
        canvas.width=Math.ceil(view.width);canvas.height=Math.ceil(view.height);
        await pdfPage.render({canvas,viewport:view}).promise;
        if(version!==thumbGeneration)return;
        const ctx=canvas.getContext('2d');
        const plan=p.flowPreview?.plan;
        if(plan&&view.rotation===0){
          const src=document.createElement('canvas');src.width=canvas.width;src.height=canvas.height;src.getContext('2d').drawImage(canvas,0,0);
          paintFlow(ctx,src,plan,view);src.width=src.height=1;
        }
        setMap(ctx,base,view);for(const op of p.ops)drawOp(ctx,shiftedOp(op,plan));ctx.resetTransform();
      }catch(e){console.warn('Miniatura no disponible',e);}
    }
  }
  void run();
}
async function goto(index){
  if(state.busy||index<0||index>=state.pages.length)return;
  finishInline(true);state.current=index;state.selection=null;state.draft=null;
  refreshControls();
  for(const b of $('pageList').children)b.classList.toggle('selected',b.dataset.pageId===page().id);
  await renderPage();
}
async function movePage(step){
  const target=state.current+step;
  if(target<0||target>=state.pages.length||state.busy)return;
  finishInline(true);recordUndo('Mover página');clearExportResult();
  [state.pages[state.current],state.pages[target]]=[state.pages[target],state.pages[state.current]];
  state.current=target;refreshControls();await refreshThumbs();await renderPage();
}
async function rotatePage(){
  if(!page()||state.busy)return;
  finishInline(true);recordUndo('Rotar página');clearExportResult();page().rotation=normAngle(page().rotation+90);
  await refreshThumbs();await renderPage();
}
async function deletePage(){
  if(!page()||state.busy)return;
  if(!confirm('¿Eliminar esta página del documento?'))return;
  finishInline(true);recordUndo('Eliminar página');clearExportResult();
  const removed=state.pages.splice(state.current,1)[0];sessionSources.add(removed.source);
  state.current=Math.max(0,Math.min(state.current,state.pages.length-1));state.selection=null;state.view=null;
  if(!state.pages.length){
    if(renderTask){try{renderTask.cancel()}catch{}}state.renderNumber++;$('pageList').replaceChildren();
    for(const id of ['pdfCanvas','editCanvas']){$(id).width=1;$(id).height=1;}
    refreshControls();return;
  }
  refreshControls();await refreshThumbs();await renderPage();
}
// La fuente incrustada se usa cuando PDF.js puede mostrar todos los glifos
// del nuevo texto. En caso contrario, se conserva la familia y el estilo más
// cercanos que el navegador puede representar.
const fontOptions=['Arial','Calibri','Aptos','Times New Roman','Cambria','Helvetica','Courier New','Verdana','Tahoma','Georgia','Trebuchet MS','Century Gothic','Garamond','Segoe UI','sans-serif','serif','monospace'];
const measure=document.createElement('canvas').getContext('2d');
const safeFamily = name => JSON.stringify(String(name || 'Arial').replace(/[\u0000-\u001f]/g,'').slice(0,100));
function cleanFontName(name){
  return String(name||'').replace(/^[A-Z]{6}\+/,'').replace(/[_]+/g,' ').trim();
}
function fontFamilyProfile(raw,style,f){
  const name=cleanFontName(raw), n=name.toLowerCase().replace(/[^a-z0-9]/g,'');
  const families=[
    [/timesnewroman|timesroman|timesbold|timesitalic|^times$/,'Times New Roman'],
    [/calibri/,'Calibri'],[/aptos/,'Aptos'],[/cambria/,'Cambria'],
    [/arial/,'Arial'],[/helvetica/,'Helvetica'],[/liberationsans/,'Arial'],
    [/liberationserif|foxitserif/,'Times New Roman'],[/courier|liberationmono|foxitfixed/,'Courier New'],
    [/segoeui/,'Segoe UI'],[/trebuchet/,'Trebuchet MS'],[/centurygothic/,'Century Gothic'],
    [/verdana/,'Verdana'],[/tahoma/,'Tahoma'],[/georgia/,'Georgia'],[/garamond/,'Garamond'],
    [/palatino/,'Palatino Linotype'],[/roboto/,'Roboto'],[/noto/,'Noto Sans'],[/opensans/,'Open Sans']
  ];
  const known=families.find(([regex])=>regex.test(n));
  const generic=/mono|fixed|courier/i.test(f?.fallbackName||style?.fontFamily||name)?'monospace':
    /(?:^|[^a-z])serif/i.test(f?.fallbackName||style?.fontFamily||'')&&!/sans/i.test(f?.fallbackName||style?.fontFamily||'')?'serif':'sans-serif';
  const family=known?.[1]||name.replace(/(?:[- ,]?(?:regular|medium|book|bolditalic|boldoblique|semibold|demibold|bold|italic|oblique|heavy|black|psmt|mt))+$/i,'').replace(/([a-z])([A-Z])/g,'$1 $2').trim()||
    (generic==='serif'?'Times New Roman':generic==='monospace'?'Courier New':'Arial');
  const bold=!!(f?.bold||f?.black||/bold|heavy|black|demi/i.test(name));
  const italic=!!(f?.italic||/italic|oblique/i.test(name));
  return {name:name||family,family,generic,bold,italic};
}
function canDisplayExact(profile,text,bold,italic){
  return !!(profile?.embeddedName && profile.embeddedReady && bold===profile.bold && italic===profile.italic &&
    Array.from(text.replace(/\n/g,'')).every(c=>profile.glyphs.has(c)));
}
function fallbackFont(op){
  const profile=op.sourceFont,auto=(op.fontChoice||'auto')==='auto';
  const name=(auto?(profile?.family||op.fontFamily||'Arial'):op.fontChoice)||'Arial';
  const generic=auto?(profile?.generic||'sans-serif'):/serif|cambria|times|georgia|garamond/i.test(name)&&!/sans/i.test(name)?'serif':/mono|courier/i.test(name)?'monospace':'sans-serif';
  const family=['sans-serif','serif','monospace'].includes(name)?name:safeFamily(name)+', '+generic;
  return (op.italic?'italic ':'normal ')+(op.bold?'700 ':'400 ')+op.fontSize+'px '+family;
}
function fontForLine(op,line){
  const f=op.sourceFont,canUse=(op.fontChoice||'auto')==='auto'&&f?.embeddedReady&&!!op.bold===f.bold&&!!op.italic===f.italic;
  const normalFont=fallbackFont(op),embeddedFont=canUse?op.fontSize+'px '+safeFamily(f.embeddedName):null;
  if(!line)return {font:normalFont,text:'',exact:false,segments:[]};
  const segments=[];
  for(const char of Array.from(line)){
    const exact=!!(canUse&&f.glyphs.has(char));
    const font=exact?embeddedFont:normalFont;
    const glyph=exact?f.glyphs.get(char):char;
    const last=segments.at(-1);
    if(last&&last.font===font)last.text+=glyph;
    else segments.push({font,text:glyph,exact});
  }
  return {font:segments[0]?.font||normalFont,text:segments.map(x=>x.text).join(''),exact:segments.every(x=>x.exact),segments};
}
function lineMeasure(op,line){
  const spec=fontForLine(op,line);
  const segments=spec.segments.map(segment=>{measure.font=segment.font;return {...segment,width:Math.max(0,measure.measureText(segment.text).width)};});
  return {...spec,segments,width:segments.reduce((a,b)=>a+b.width,0)};
}
const lineStep=op=>Number.isFinite(op.lineStep)&&op.lineStep>0?op.lineStep:op.fontSize*1.22;
function textLayout(op){
  const lines=op.text.split('\n');
  return lines.map(line=>{
    const measured=lineMeasure(op,line),sourceScale=op.kind==='replace'?(op.sourceScale||1):1;
    let scale=sourceScale;
    const available=Math.max(1,(op.coverW||0)-(op.insetX||0)*2);
    if(op.kind==='replace'&&lines.length===1&&op.fit!==false&&measured.width*scale>available)scale=available/Math.max(1,measured.width);
    const width=measured.width*scale;
    const slack=op.kind==='replace'?Math.max(0,available-width):0;
    const align=op.align==='right'?slack:op.align==='center'?slack/2:0;
    return {...measured,scale,width,offset:(op.insetX??0.5)+align};
  });
}
function textSize(op){
  const lines=textLayout(op);
  return {w:Math.max(8,...lines.map(l=>l.width+l.offset))+2,h:Math.max(8,(op.baselineOffset??op.fontSize*.92)+(lines.length-1)*lineStep(op)+op.fontSize*.27)};
}
function bounds(op){
  if(op.kind==='text'||op.kind==='replace'){
    const t=textSize(op);return {x:op.x,y:op.y,w:Math.max(t.w,op.coverW||0),h:Math.max(t.h,op.coverH||0)};
  }
  return {x:op.x,y:op.y,w:op.w,h:op.h};
}
function drawOp(ctx,op){
  ctx.save();
  if(op.kind==='replace'){
    ctx.fillStyle=op.background||'#fff';ctx.fillRect(op.x,op.y,op.coverW,op.coverH);
  }
  if(op.kind==='text'||op.kind==='replace'){
    ctx.fillStyle=op.color;ctx.textBaseline='alphabetic';
    textLayout(op).forEach((line,i)=>{
      ctx.save();
      ctx.translate(op.x+line.offset,op.y+(op.baselineOffset??op.fontSize*.92)+i*lineStep(op));
      ctx.scale(line.scale,1);
      let x=0;
      for(const seg of line.segments){ctx.font=seg.font;ctx.fillText(seg.text,x,0);x+=seg.width;}
      ctx.restore();
    });
  }else if(op.kind==='highlight'){
    ctx.fillStyle='rgba(255,221,68,.40)';ctx.fillRect(op.x,op.y,op.w,op.h);
  }else if(op.kind==='whiteout'){
    ctx.fillStyle='#fff';ctx.fillRect(op.x,op.y,op.w,op.h);
  }else if(op.kind==='image'&&op.image?.complete){
    ctx.drawImage(op.image,op.x,op.y,op.w,op.h);
  }
  ctx.restore();
}

function imageHandles(op){
  return [{key:'nw',x:op.x,y:op.y,sx:-1,sy:-1},{key:'ne',x:op.x+op.w,y:op.y,sx:1,sy:-1},
    {key:'sw',x:op.x,y:op.y+op.h,sx:-1,sy:1},{key:'se',x:op.x+op.w,y:op.y+op.h,sx:1,sy:1}];
}
function hitImageHandle(point,op){
  if(!op||op.kind!=='image'||state.mode!=='select')return null;
  const tolerance=9/Math.max(.1,state.view?.zoom||1);
  return imageHandles(op).find(h=>Math.abs(point.x-h.x)<=tolerance&&Math.abs(point.y-h.y)<=tolerance)||null;
}
function drawImageHandles(ctx,op,zoom){
  ctx.save();ctx.setLineDash([]);const unit=1/Math.max(.1,zoom),side=8*unit;
  ctx.strokeStyle='#2469c6';ctx.lineWidth=1.2*unit;ctx.strokeRect(op.x,op.y,op.w,op.h);
  for(const h of imageHandles(op)){ctx.fillStyle='#fff';ctx.fillRect(h.x-side/2,h.y-side/2,side,side);ctx.strokeRect(h.x-side/2,h.y-side/2,side,side);}
  ctx.restore();
}
function resizeImageFromCorner(op,original,handle,point,base,stretch=false){
  const {sx,sy}=handle,anchorX=sx>0?original.x:original.x+original.w,anchorY=sy>0?original.y:original.y+original.h;
  const dx=Math.max(0,(point.x-anchorX)*sx),dy=Math.max(0,(point.y-anchorY)*sy);
  const maxW=sx>0?base.width-anchorX:anchorX,maxH=sy>0?base.height-anchorY:anchorY;
  let w,h;
  if(stretch){w=clamp(dx,Math.min(3,maxW),maxW);h=clamp(dy,Math.min(3,maxH),maxH);}
  else{
    const maxScale=Math.min(maxW/original.w,maxH/original.h);
    const minScale=Math.min(maxScale,Math.max(3/original.w,3/original.h));
    const scale=clamp((dx*original.w+dy*original.h)/(original.w**2+original.h**2),minScale,maxScale);
    w=original.w*scale;h=original.h*scale;
  }
  op.w=w;op.h=h;op.x=sx>0?anchorX:anchorX-w;op.y=sy>0?anchorY:anchorY-h;
}

function drawOverlay(){
  if(!state.view||state.view.id!==page()?.id)return;
  const {base,view,ratio,zoom}=state.view;
  const canvas=$('editCanvas'),ctx=canvas.getContext('2d');
  ctx.resetTransform();ctx.clearRect(0,0,canvas.width,canvas.height);
  const flow=displayFlowPlan(page());if(flow)paintFlow(ctx,$('pdfCanvas'),flow,view,ratio);
  setMap(ctx,base,view,ratio);
  const activeInline=inlineEditor?.pageId===page().id?inlineEditor:null;
  const changed=activeInline&&activeInline.input.value!==activeInline.original;
  for(const op of page().ops)if(!changed||op.id!==activeInline.existingId)drawOp(ctx,shiftedOp(op,flow));
  if(changed){
    const draft={...activeInline.op,text:activeInline.input.value};
    if(draft.kind==='replace'||draft.text.trim())drawOp(ctx,shiftedOp(draft,flow));
  }
  if(state.draft){drawOp(ctx,state.draft);const b=bounds(state.draft);ctx.strokeStyle='#286bcb';ctx.lineWidth=1.3/zoom;ctx.setLineDash([4/zoom,3/zoom]);ctx.strokeRect(b.x,b.y,b.w,b.h);}
  const op=selected();
  if(op&&!activeInline&&op.kind==='image'){drawImageHandles(ctx,shiftedOp(op,flow),zoom);}
  else if(op&&!activeInline&&op.kind!=='replace'&&op.kind!=='text'){
    const b=bounds(op);ctx.setLineDash([4/zoom,3/zoom]);ctx.strokeStyle='#2469c6';ctx.lineWidth=1.5/zoom;ctx.strokeRect(b.x-1,b.y-1,b.w+2,b.h+2);
  }
  ctx.resetTransform();
}
function editLabel(op){return ({text:'Texto',replace:'Corrección',highlight:'Resaltado',whiteout:'Cubrir',image:'Imagen/firma'})[op.kind]+(op.text?': '+op.text:'');}
function updateProperties(){
  const op=selected(),ops=page()?.ops||[];
  $('editCount').textContent=ops.length;
  $('editList').replaceChildren();
  if(!ops.length){const p=document.createElement('p');p.className='empty-edits';p.textContent='Sin ediciones';$('editList').append(p);}
  for(const a of ops){
    const b=document.createElement('button');b.className='edit-item'+(a.id===state.selection?' selected':'');b.textContent=editLabel(a);b.addEventListener('click',()=>selectOp(a));$('editList').append(b);
  }
  $('opEditor').classList.toggle('hidden',!op);
  if($('inlineStyleOptions'))$('inlineStyleOptions').classList.toggle('hidden',op?.kind!=='replace');
  if(!op)return;
  $('removeEdit').textContent=op.kind==='image'?'Eliminar imagen (Supr)':'Eliminar edición';
  const isText=op.kind==='text'||op.kind==='replace';
  $('textEditLabel').classList.toggle('hidden',!isText);$('opText').classList.toggle('hidden',!isText);
  $('sizeFields').classList.toggle('hidden',isText);
  if(isText){$('opText').value=op.text;setStyleControls('side',op,op.sourceFont);}
  else{$('opWidth').value=Math.round(op.w*10)/10;$('opHeight').value=Math.round(op.h*10)/10;}
}
function selectOp(op){
  if(state.mode!=='select')setMode('select');
  state.selection=op?.id||null;updateProperties();drawOverlay();
}
function addOp(op){
  if(!page())return;
  recordUndo(op.kind==='image'?'Insertar imagen':op.kind==='highlight'?'Resaltar texto':op.kind==='whiteout'?'Cubrir área':'Agregar edición');clearExportResult();op.id=uid();page().ops.push(op);setMode('select');state.selection=op.id;updateProperties();drawOverlay();void refreshThumbs();
}
function localPoint(event){
  if(!state.view)return null;
  const r=$('editCanvas').getBoundingClientRect();
  const x=(event.clientX-r.left)*state.view.view.width/r.width;
  const y=(event.clientY-r.top)*state.view.view.height/r.height;
  const [bx,by]=mapPoint(state.view.view,state.view.base,x,y);
  const flow=displayFlowPlan(page());const originalY=flow&&by>=flow.start+flow.delta&&by<flow.end+flow.delta?by-flow.delta:by;
  return {x:clamp(bx,0,state.view.base.width),y:clamp(originalY,0,state.view.base.height)};
}
function hitOp(p){
  return [...page().ops].reverse().find(op=>{const b=bounds(op);return p.x>=b.x-3&&p.y>=b.y-3&&p.x<=b.x+b.w+3&&p.y<=b.y+b.h+3;});
}
const pageFontMaps=new WeakMap();
async function collectGlyphs(pdfPage){
  if(pageFontMaps.has(pdfPage))return pageFontMaps.get(pdfPage);
  const job=(async()=>{
    const map=new Map();
    const ops=await pdfPage.getOperatorList();
    let current=null,stack=[];
    for(let i=0;i<ops.fnArray.length;i++){
      const fn=ops.fnArray[i],args=ops.argsArray[i];
      if(fn===pdfjs.OPS.save)stack.push(current);
      else if(fn===pdfjs.OPS.restore)current=stack.length?stack.pop():null;
      else if(fn===pdfjs.OPS.setFont){current=args?.[0];if(current&&!map.has(current))map.set(current,new Map());}
      else if(current&&(fn===pdfjs.OPS.showText||fn===pdfjs.OPS.showSpacedText||fn===pdfjs.OPS.nextLineShowText)){
        const walk=value=>{
          if(Array.isArray(value)){value.forEach(walk);return;}
          if(value&&typeof value==='object'&&typeof value.unicode==='string'&&Array.from(value.unicode).length===1&&
            typeof value.fontChar==='string'&&!value.accent&&value.isInFont!==false)map.get(current).set(value.unicode,value.fontChar);
        };
        walk(args);
      }
    }
    return map;
  })().catch(()=>new Map());
  pageFontMaps.set(pdfPage,job);
  return job;
}
function sourceFontProfile(pdfPage,item,style,glyphMaps){
  let f=null;
  try{if(pdfPage.commonObjs.has(item.fontName))f=pdfPage.commonObjs.get(item.fontName);}catch{}
  const profile=fontFamilyProfile(f?.name||f?.systemFontInfo?.baseFontName||style?.fontSubstitution||'',style,f);
  const glyphs=new Map(glyphMaps.get(item.fontName)||[]);
  // PDF.js convierte los códigos internos del PDF a los glifos de una fuente
  // web temporal. Recuperamos además los códigos disponibles del subconjunto.
  if(f?.toFontChar&&f?.toUnicode){
    const unicodeMap=f.toUnicode._map;
    for(const key of Object.keys(f.toFontChar)){
      const code=f.toFontChar[key];
      let str=unicodeMap?.[key];
      if(!str&&Number.isInteger(f.toUnicode.firstChar)&&+key>=f.toUnicode.firstChar&&+key<=f.toUnicode.lastChar)str=String.fromCodePoint(+key);
      if(typeof str!=='string'||Array.from(str).length!==1||glyphs.has(str))continue;
      try{
        if(typeof code==='number'&&code>0)glyphs.set(str,String.fromCodePoint(code));
        else if(typeof code==='string'&&Array.from(code).length===1)glyphs.set(str,code);
      }catch{}
    }
  }
  const embeddedName=f?.cssFontInfo?.fontFamily||f?.loadedName||item.fontName;
  const embeddedReady=!!(f&&!f.missingFile&&!f.disableFontFace&&!f.isType3Font&&!f.isInvalidPDFjsFont&&document.fonts&&
    [...document.fonts].some(face=>String(face.family).replace(/["']/g,'')===embeddedName&&face.status==='loaded'));
  return {...profile,glyphs,embeddedName,embeddedReady};
}
function rgbHex(rgb){return '#'+rgb.map(v=>Math.round(clamp(v,0,255)).toString(16).padStart(2,'0')).join('');}
function detectColors(box,view){
  const defaultColors={color:'#111827',background:'#ffffff'};
  try{
    const canvas=$('pdfCanvas'),ctx=canvas.getContext('2d',{willReadFrequently:true});
    const points=[[box.x,box.y],[box.x+box.w,box.y],[box.x,box.y+box.h],[box.x+box.w,box.y+box.h]].map(([x,y])=>mapPoint(view.base,view.view,x,y).map(n=>n*view.ratio));
    const xx=clamp(Math.floor(Math.min(...points.map(p=>p[0]))),0,canvas.width-1),yy=clamp(Math.floor(Math.min(...points.map(p=>p[1]))),0,canvas.height-1);
    const right=clamp(Math.ceil(Math.max(...points.map(p=>p[0]))),xx+1,canvas.width),bottom=clamp(Math.ceil(Math.max(...points.map(p=>p[1]))),yy+1,canvas.height);
    const w=right-xx,h=bottom-yy;
    if(w<2||h<2||w*h>2000000)return defaultColors;
    const pixels=ctx.getImageData(xx,yy,w,h).data,bins=new Map(),samples=[];
    const stride=Math.max(1,Math.floor(Math.sqrt(w*h/9000)));
    for(let y=0;y<h;y+=stride)for(let x=0;x<w;x+=stride){
      const index=(y*w+x)*4;
      if(pixels[index+3]<224)continue;
      const c=[pixels[index],pixels[index+1],pixels[index+2]];
      samples.push(c);
      const k=c.map(v=>v>>4).join(',');
      const a=bins.get(k)||{n:0,sum:[0,0,0]};a.n++;for(let i=0;i<3;i++)a.sum[i]+=c[i];bins.set(k,a);
    }
    if(!samples.length)return defaultColors;
    const bgBucket=[...bins.values()].sort((a,b)=>b.n-a.n)[0];
    const bg=bgBucket.sum.map(x=>x/bgBucket.n);
    const distance=c=>Math.hypot(c[0]-bg[0],c[1]-bg[1],c[2]-bg[2]);
    const max=Math.max(...samples.map(distance));
    if(max<25)return {color:'#111827',background:rgbHex(bg)};
    const ink=samples.filter(c=>distance(c)>=Math.max(40,max*.86));
    if(!ink.length)return defaultColors;
    const fg=[0,1,2].map(i=>ink.reduce((a,c)=>a+c[i],0)/ink.length);
    const neutral=Math.max(...fg)-Math.min(...fg)<12&&Math.max(...fg)<45;
    return {color:neutral?'#000000':rgbHex(fg),background:Math.min(...bg)>245?'#ffffff':rgbHex(bg)};
  }catch{return defaultColors;}
}
function makeTarget(item,style,profile,t,base,p){
  const fontSize=clamp(Math.hypot(t[2],t[3]),1,300);
  if(Math.abs(t[1])>fontSize*.25||Math.abs(t[2])>fontSize*.25||style?.vertical)return null;
  const advance=Math.max(1,item.width*base.scale*(base.userUnit||1));
  const ascent=clamp(Math.max(.92,Number(style?.ascent)||.87),.92,1.25),desc=Math.max(.23,Math.min(.45,Math.abs(Number(style?.descent)||.2)));
  const baseline=t[5],origin=t[4],padding=Math.min(.75,Math.max(.2,fontSize*.045));
  const runY=baseline-fontSize*ascent-padding;
  const runH=fontSize*(ascent+desc)+padding*2;
  const tolerance=Math.max(.6,Math.min(3,fontSize*.35));
  if(p.x<origin-tolerance||p.x>origin+advance+tolerance||p.y<runY-tolerance||p.y>runY+runH+tolerance)return null;
  const baseStyle={fontChoice:'auto',sourceFont:profile,fontSize,bold:profile.bold,italic:profile.italic};
  const fullMeasured=lineMeasure(baseStyle,item.str).width;
  const sourceScale=clamp(advance/Math.max(.1,fullMeasured),.55,1.85);
  const prefixWidth=prefix=>lineMeasure(baseStyle,prefix).width*advance/Math.max(.1,fullMeasured);
  function build(text,x,width){
    return {text,x:x-padding,y:runY,w:Math.max(1,width+padding*2),h:runH,fontSize,
      sourceFont:profile,bold:profile.bold,italic:profile.italic,sourceScale,baselineOffset:baseline-runY,insetX:padding,
      align:/^\s*[$€£]?\s*[-(]?[\d.,% )]+\s*$/.test(text)?'right':'left',fit:/^\s*[$€£]?\s*[-(]?[\d.,% )]+\s*$/.test(text)};
  }
  const full=build(item.str,origin,advance);
  const matches=[...item.str.matchAll(/\S+/gu)];
  if(matches.length<2)return full;
  let best=null,dist=Infinity;
  for(const match of matches){
    const l=prefixWidth(item.str.slice(0,match.index)),r=prefixWidth(item.str.slice(0,match.index+match[0].length));
    const d=p.x<origin+l?origin+l-p.x:p.x>origin+r?p.x-origin-r:0;
    if(d<dist){dist=d;best=build(match[0],origin+l,Math.max(1,r-l));best.nativeDelta=normNative(item.str.slice(0,match.index)).length;}
  }
  if(best)full.word=best;
  return full;
}
function collectLineRuns(data,base,p){
  const runs=[];
  for(const item of data.items){
    if(!item.str?.trim()||!item.transform)continue;
    const t=pdfjs.Util.transform(base.transform,item.transform),style=data.styles?.[item.fontName]||{};
    const size=Math.hypot(t[2],t[3]);
    if(size<.5||style.vertical||t[0]<0||Math.abs(t[1])>size*.25||Math.abs(t[2])>size*.25)continue;
    const w=Math.max(.2,item.width*base.scale*(base.userUnit||1));
    const ascent=clamp(Number(style.ascent)||.87,.55,1.25),descent=Math.max(.12,Math.min(.45,Math.abs(Number(style.descent)||.2)));
    if(p.y<t[5]-size*(ascent+.8)-2||p.y>t[5]+size*(descent+.8)+2)continue;
    runs.push({item,t,style,size,x:t[4],right:t[4]+w,baseline:t[5],top:t[5]-size*ascent,bottom:t[5]+size*descent});
  }
  return runs;
}
function hitRun(runs,p){
  const candidates=[];
  for(const r of runs){
    const dx=Math.max(0,r.x-p.x,p.x-r.right),dy=Math.max(0,r.top-p.y,p.y-r.bottom);
    const tolerance=Math.max(.8,Math.min(3,r.size*.35));
    if(dx<=tolerance&&dy<=tolerance)candidates.push({r,score:dx*3+dy*4+Math.abs((r.top+r.bottom)/2-p.y)*.12});
  }
  return candidates.sort((a,b)=>a.score-b.score)[0]?.r||null;
}
function stitchLine(anchor,runs){
  // Mantener la separación de las columnas y el formato: solo unir fragmentos
  // de la misma fuente, tamaño y línea de base que sean realmente contiguos.
  const compatible=r=>r.item.fontName===anchor.item.fontName&&
    Math.abs(r.size-anchor.size)<=Math.max(.18,anchor.size*.12)&&
    Math.abs(r.baseline-anchor.baseline)<=Math.max(.32,anchor.size*.19)&&Math.abs(r.t[0]/r.size-anchor.t[0]/anchor.size)<.2;
  const row=runs.filter(compatible).sort((a,b)=>a.x-b.x);
  let i=row.indexOf(anchor),j=i;
  const maxGap=Math.max(1.2,anchor.size*1.35);
  const joins=(a,b)=>b.x-a.right<=maxGap&&b.x-a.right>=-Math.max(.4,anchor.size*.16);
  while(i>0&&joins(row[i-1],row[i]))i--;
  while(j<row.length-1&&joins(row[j],row[j+1]))j++;
  return row.slice(i,j+1);
}
function syntheticLine(group,base){
  const first=group[0],last=group[group.length-1];
  let text=first.item.str;
  for(let i=1;i<group.length;i++){
    const previous=group[i-1],current=group[i];
    const gap=current.x-previous.right;
    if(!/\s$/u.test(text)&&!/^\s/u.test(current.item.str)&&gap>first.size*.04)text+=' ';
    text+=current.item.str;
  }
  return {...first.item,str:text,width:(last.right-first.x)/(base.scale*(base.userUnit||1))};
}
async function findText(p){
  const view=state.view;
  if(!view)return null;
  const [data,glyphMaps]=await Promise.all([view.pdfPage.getTextContent(),collectGlyphs(view.pdfPage)]);
  if(state.view!==view)return null;
  await prepareFlowLayout(page(),view.base,data);
  if(state.view!==view)return null;
  const runs=collectLineRuns(data,view.base,p),anchor=hitRun(runs,p);
  if(!anchor)return null;
  const group=stitchLine(anchor,runs),first=group[0];
  const item=syntheticLine(group,view.base);
  const profile=sourceFontProfile(view.pdfPage,anchor.item,anchor.style,glyphMaps);
  const target=makeTarget(item,first.style,profile,first.t,view.base,p);
  if(target){
    // Usa el interlineado de renglones vecinos con la misma fuente si se detecta.
    const neighboring=[];
    for(const it of data.items){
      if(it===first.item||it.fontName!==first.item.fontName||!it.str?.trim()||!it.transform)continue;
      const t=pdfjs.Util.transform(view.base.transform,it.transform);
      const size=Math.hypot(t[2],t[3]),distance=Math.abs(t[5]-first.baseline);
      if(Math.abs(size-first.size)<first.size*.1&&Math.abs(t[4]-first.x)<first.size*.8&&distance>=first.size*1.10&&distance<=first.size*1.8)neighboring.push(distance);
    }
    const step=neighboring.length?Math.min(...neighboring):first.size*1.22;
    target.lineStep=step;target.horizontalScale=Math.abs(first.t[0])/Math.max(.001,first.size);
    if(target.word){target.word.lineStep=step;target.word.horizontalScale=target.horizontalScale;target.word.wordOnly=true;}
    const firstIndex=data.items.indexOf(first.item);
    const baseOffset=firstIndex>=0?normNative(data.items.slice(0,firstIndex).map(z=>z.str||'').join('')).length:null;
    target.nativeOffset=baseOffset;
    Object.assign(target,detectColors(target,view));
    if(target.word){target.word.nativeOffset=baseOffset===null?null:baseOffset+(target.word.nativeDelta||0);Object.assign(target.word,detectColors(target.word,view));}
  }
  return target;
}

async function nearbyTextStyle(point){
  const v=state.view;if(!v)return null;
  try{
    const [data,glyphMaps]=await Promise.all([v.pdfPage.getTextContent(),collectGlyphs(v.pdfPage)]);
    let best=null,score=Infinity;
    for(const item of data.items){
      if(!item.str?.trim()||!item.transform)continue;
      const t=pdfjs.Util.transform(v.base.transform,item.transform),size=Math.hypot(t[2],t[3]),style=data.styles?.[item.fontName]||{};
      if(size<1||size>100||style.vertical||Math.abs(t[1])>size*.25||Math.abs(t[2])>size*.25)continue;
      const right=t[4]+item.width*v.base.scale*(v.base.userUnit||1);
      const dx=Math.max(0,t[4]-point.x,point.x-right),dy=Math.abs(point.y-t[5]);const distance=dy+dx*.4;
      if(distance<score){score=distance;best={item,t,size,style};}
    }
    if(!best)return null;
    const {item,t,size,style}=best,profile=sourceFontProfile(v.pdfPage,item,style,glyphMaps);
    const color=detectColors({x:t[4],y:t[5]-size,w:Math.max(2,item.width*v.base.scale*(v.base.userUnit||1)),h:size*1.25},v).color;
    return {sourceFont:profile,nativeFontID:item.fontName,fontSize:size,fontChoice:'auto',bold:profile.bold,italic:profile.italic,color,lineStep:size*1.22};
  }catch{return null;}
}

function optionsHTML(){
  return '<option value="auto">Automática / original</option>'+fontOptions.map(f=>'<option value="'+f+'">'+f+'</option>').join('');
}
function installFontControls(){
  const side=$('styleFields'),font=document.createElement('div');
  font.innerHTML='<label for="fontChoice">Tipo de letra</label><select id="fontChoice" style="width:100%;border:1px solid #d9e0e8;border-radius:6px;padding:8px;background:#fff;color:#1b2b40">'+optionsHTML()+'</select><p id="fontNote" style="font-size:11px;color:#66758a;margin:6px 0 10px">Fuente automática</p>';
  side.prepend(font);
  const italic=document.createElement('label');italic.className='check-label';italic.innerHTML='<input id="italic" type="checkbox"> Cursiva';side.append(italic);
  const align=document.createElement('div');align.id='inlineStyleOptions';align.className='hidden';
  align.innerHTML='<label class="check-label"><input id="inlineFit" type="checkbox" checked> Ajustar al espacio original</label><label for="inlineAlign">Alineación</label><select id="inlineAlign" style="width:100%;padding:8px;border:1px solid #d9e0e8;border-radius:6px"><option value="left">Izquierda</option><option value="center">Centro</option><option value="right">Derecha</option></select>';
  side.append(align);
  $('fontSize').min='1';$('fontSize').max='300';$('fontSize').step='0.1';
}
function setStyleControls(area,op,source){
  $('fontChoice').value=op.fontChoice||'auto';
  if(!$('fontChoice').value)$('fontChoice').value='auto';
  $('fontSize').value=Number((op.fontSize||12).toFixed(2));
  $('textColor').value=op.color||'#111827';
  $('bold').checked=!!op.bold;$('italic').checked=!!op.italic;
  const native=op.kind==='replace';
  for(const id of ['fontChoice','fontSize','textColor','bold','italic','inlineFit'])$(id).disabled=native;
  $('fontNote').textContent=native?'Formato original conservado en la exportación nativa. '+(source?'Fuente: '+source.name+'.':''):(source?'Detectada: '+source.name:'Selecciona una familia o usa la automática.');
  $('colorLabel').textContent=$('textColor').value;
  $('inlineStyleOptions').classList.toggle('hidden',op.kind!=='replace');
  $('inlineFit').checked=op.fit!==false;$('inlineAlign').value=op.align||'left';
}
function readStyles(){
  return {fontSize:clamp(Number($('fontSize').value)||12,1,300),color:$('textColor').value,bold:$('bold').checked,italic:$('italic').checked,fontChoice:$('fontChoice').value||'auto'};
}
// Un único campo editable situado sobre la coordenada exacta de la página.
// Se confirma con Ctrl+Enter o al salir del campo; Escape descarta sin crear otra edición.
function makeInlineOperation(point,target,freeStyle=null){
  if(!target)return {kind:'text',...point,...readStyles(),...(freeStyle||{}),text:''};
  return {kind:'replace',x:target.x,y:target.y,text:target.text,nativeOriginal:target.text,nativeOffset:target.nativeOffset,
    fontSize:target.fontSize,color:target.color,bold:target.bold,italic:target.italic,fontChoice:'auto',
    coverW:target.w,coverH:target.h,sourceFont:target.sourceFont,sourceScale:target.sourceScale,
    baselineOffset:target.baselineOffset,insetX:target.insetX,background:target.background,fit:target.fit!==false,align:target.align,
    lineStep:target.lineStep,horizontalScale:target.horizontalScale,wordOnly:!!target.wordOnly};
}
function positionInline(){
  const edit=inlineEditor,view=state.view;
  if(!edit||!view||view.id!==edit.pageId)return;
  const {input,op}=edit;
  const visual=shiftedOp(op,displayFlowPlan(page()));
  const a=mapPoint(view.base,view.view,visual.x,visual.y),b=mapPoint(view.base,view.view,visual.x+1,visual.y),c=mapPoint(view.base,view.view,visual.x,visual.y+1);
  input.style.transform='matrix('+[b[0]-a[0],b[1]-a[1],c[0]-a[0],c[1]-a[1],a[0],a[1]].join(',')+')';
  // El campo nativo recibe las teclas y el foco; el lienzo dibuja la vista
  // real, usando los glifos del PDF, mientras se está escribiendo.
  const manual=op.fontChoice==='auto'?(op.sourceFont?.family||'Arial'):op.fontChoice;
  const fontOp={...op,fontChoice:manual};
  const lines=input.value.split('\n');
  const measured=lines.map(line=>lineMeasure(fontOp,line).width);
  input.style.font=fontForLine(fontOp,'').font;
  input.style.color='transparent';
  input.style.background='transparent';
  input.style.webkitTextFillColor='transparent';
  input.style.caretColor=op.color;
  input.style.lineHeight=lineStep(op)+'px';
  input.style.textAlign=op.align==='right'?'right':op.align==='center'?'center':'left';
  const pad=op.insetX??0.5;
  input.style.padding='0 '+pad+'px';
  const preview=textLayout({...op,text:input.value});
  const minWidth=op.kind==='replace'?(op.coverW||2):Math.max(20,op.fontSize*4);
  const width=Math.max(minWidth,...preview.map(l=>l.width+l.offset+pad));
  const characters=Array.from(lines[0]||'').length;
  const firstWidth=preview[0]?.width||0;
  input.style.letterSpacing=characters>1?clamp((firstWidth-(measured[0]||0))/(characters-1),-op.fontSize*.4,op.fontSize*.4)+'px':'normal';
  input.style.width=Math.max(2,Math.min(width,Math.max(2,view.base.width-op.x)))+'px';
  input.style.height=Math.max(op.coverH||0,lineStep(op)*lines.length+0.5)+'px';
}

// Los renglones nuevos deben caber en el ancho original y en una zona realmente
// vacía de la página. No se empuja ni se tapa el contenido que ya existe.
function multilineGeometry(op,base){
  const lines=String(op.text||'').split('\n');
  if(op.kind!=='replace'||lines.length<2)return null;
  if(op.wordOnly)throw Error('Selecciona el renglón completo, no una sola palabra, para insertar líneas.');
  if(!op.coverW||!Number.isFinite(op.x)||!Number.isFinite(op.y))throw Error('No se pudo verificar el espacio de este renglón.');
  if(lines.length>40)throw Error('Demasiados renglones para una sola inserción.');
  const size=op.fontSize,step=lineStep(op),baseline=op.y+(op.baselineOffset??size*.92);
  const width=Math.max(0,op.coverW-(op.insetX||0)*2);
  const layouts=textLayout(op);
  if(layouts.some(l=>l.width>width+Math.max(.8,size*.08)))throw Error('Un renglón supera el ancho original. Divídelo con Enter para conservar el tamaño de letra.');
  const x=Math.max(0,op.x),y=baseline+step-size*.90;
  const right=op.x+op.coverW,bottom=baseline+step*(lines.length-1)+size*.32;
  if(right>base.width+.1||bottom>base.height-.6||y<0)throw Error('No hay espacio libre suficiente en esta página.');
  return {x,y,w:right-x,h:bottom-y};
}
function validateFreeMultiline(op,view,canvas,ops,ignoreId){
  const region=multilineGeometry(op,view.base);
  if(!region)return;
  for(const other of ops||[]){
    if(other===op||(ignoreId&&other.id===ignoreId))continue;
    const b=bounds(other);
    if(region.x<b.x+b.w&&region.x+region.w>b.x&&region.y<b.y+b.h&&region.y+region.h>b.y)throw Error('Hay otra edición debajo. Elige un espacio libre para los renglones nuevos.');
  }
  const points=[[region.x,region.y],[region.x+region.w,region.y],[region.x,region.y+region.h],[region.x+region.w,region.y+region.h]].map(([x,y])=>mapPoint(view.base,view.view,x,y).map(n=>n*view.ratio));
  const left=clamp(Math.floor(Math.min(...points.map(q=>q[0]))),0,canvas.width-1),top=clamp(Math.floor(Math.min(...points.map(q=>q[1]))),0,canvas.height-1);
  const right=clamp(Math.ceil(Math.max(...points.map(q=>q[0]))),left+1,canvas.width),bottom=clamp(Math.ceil(Math.max(...points.map(q=>q[1]))),top+1,canvas.height);
  const w=right-left,h=bottom-top;
  if(w*h>8000000)throw Error('El área de inserción es demasiado grande para verificarla.');
  const pixels=canvas.getContext('2d',{willReadFrequently:true}).getImageData(left,top,w,h).data;
  const match=/^#([0-9a-f]{6})$/i.exec(op.background||'');
  const bg=match?match[1].match(/../g).map(v=>parseInt(v,16)):[255,255,255];
  let nonBackground=0;
  for(let i=0;i<pixels.length;i+=4){
    if(pixels[i+3]<200)continue;
    if(Math.hypot(pixels[i]-bg[0],pixels[i+1]-bg[1],pixels[i+2]-bg[2])>39&&++nonBackground>1)
      throw Error('El espacio inferior contiene texto, bordes, imágenes u otros elementos. No se insertará encima.');
  }
}

async function prepareFlowLayout(p,base,data){
  if(base.rotation!==0||p.rotation!==0)return null;
  if(p.flowLayout!==undefined)return p.flowLayout;
  try{
    if(base.rotation!==0||p.rotation!==0)throw Error('Página girada');
    const index=await buildNativeIndex(p);
    if(!index.sameOrder||!index.root)throw Error('Orden interno no verificable');
    const matrices=[];
    for(const n of index.operations){
      if(n.actual.every(g=>!String(g.unicode).trim()))continue;
      if(!n.tm||!n.ctmIdentity||n.unsafeClip||n.container!==index.root||n.tr>=3||n.op==="'"||n.op==='"'||Math.abs(n.rise)>1)throw Error('Posición de texto no absoluta');
      const [xmin,ymin,xmax,ymax]=base.viewBox;
      if(n.clips?.some(([x,y,w,h])=>x>xmin+.2||y>ymin+.2||x+w<xmax-.2||y+h<ymax-.2))throw Error('Recorte interno del texto');
    }
    for(const n of index.operations){
      if(!n.tm||!n.ctmIdentity||n.container!==index.root)continue;
      const [,baseline]=base.convertToViewportPoint(n.tm.x,n.tm.y+n.rise*n.tm.d);
      matrices.push({native:n,baseline,tm:n.tm});
    }
    const boxes=[];
    for(const item of data.items){
      if(!item.str?.trim()||!item.transform)continue;
      const t=pdfjs.Util.transform(base.transform,item.transform),size=Math.hypot(t[2],t[3]),style=data.styles?.[item.fontName]||{};
      if(size<.4||Math.abs(t[1])>.02||Math.abs(t[2])>.02||t[0]<=0||style.vertical)throw Error('Texto no horizontal');
      const baseline=t[5],ascent=clamp(Number(style.ascent)||.86,.55,1.15),desc=clamp(Math.abs(Number(style.descent)||.24),.12,.45);
      if(!matrices.some(m=>Math.abs(m.baseline-baseline)<.65))throw Error('Renglón sin matriz nativa verificable');
      boxes.push({x:t[4],right:t[4]+Math.max(.2,item.width*base.scale*(base.userUnit||1)),top:baseline-size*ascent,bottom:baseline+size*desc,baseline,size});
    }
    const rows=[];
    for(const b of boxes.sort((a,b)=>a.baseline-b.baseline)){
      let row=rows.at(-1);if(!row||Math.abs(row.baseline-b.baseline)>.6){row={baseline:b.baseline,top:b.top,bottom:b.bottom,boxes:[]};rows.push(row);}
      row.boxes.push(b);row.top=Math.min(row.top,b.top);row.bottom=Math.max(row.bottom,b.bottom);
    }
    p.flowLayout={rows,boxes,matrices,root:index.root};
  }catch{p.flowLayout=null;}
  return p.flowLayout;
}
function flowPlanFor(op,view,canvas,ops,ignoreId,layout){
  if(!layout||view.base.rotation!==0||view.view.rotation!==0)throw Error('Esta página no permite desplazar renglones con seguridad.');
  const {rows,boxes,matrices,root}=layout,base=view.base;
  const region=multilineGeometry(op,base);if(!region)return null;
  const baseline=op.y+(op.baselineOffset??op.fontSize*.92),delta=(String(op.text).split('\n').length-1)*lineStep(op);
  const next=rows.find(r=>r.baseline>baseline+.7);
  if(!next)throw Error('No hay otro renglón que desplazar.');
  const current=rows.filter(r=>Math.abs(r.baseline-baseline)<.75).at(-1);
  if(!current)throw Error('No se pudo verificar el renglón seleccionado.');
  // Reserva el pie de página cuando está separado del cuerpo por una zona blanca.
  let footer=null;
  for(let i=1;i<rows.length;i++)if(rows[i].baseline>base.height*.86&&rows[i].top-rows[i-1].bottom>Math.max(28,op.fontSize*2.6)){footer=rows[i];break;}
  const moving=rows.filter(r=>r.baseline>baseline+.7&&(!footer||r.baseline<footer.baseline-.65));
  if(!moving.length)throw Error('No hay espacio para desplazar el contenido sin afectar el pie de página.');
  const start=(current.bottom+next.top)/2,bodyBottom=moving.at(-1).bottom+1.2,limit=footer?footer.top-1.5:base.height-14;
  if(start<=current.baseline||bodyBottom+delta>limit)throw Error('No hay espacio suficiente para desplazar el contenido sin afectar el pie de página.');
  const shifts=[],seen=new Set();
  for(const m of matrices){
    if(m.baseline<=baseline+.7||m.baseline>moving.at(-1).baseline+.7)continue;
    if(!seen.has(m.tm.start)){seen.add(m.tm.start);shifts.push({start:m.tm.start,end:m.tm.end,value:m.tm.y-delta/(base.userUnit||1)});}
  }
  if(!shifts.length)throw Error('No se pudieron verificar las posiciones de los renglones inferiores.');
  for(const other of ops||[]){
    if(other===op||(ignoreId&&other.id===ignoreId))continue;
    if(other.kind==='replace'&&String(other.text).includes('\n'))throw Error('Confirma una sola inserción con desplazamiento por página. Puedes agregar varios renglones en esa inserción.');
    if(other.kind!=='replace'){
      const b=bounds(other);
      if(b.y<bodyBottom+delta&&b.y+b.h>start)throw Error('Hay una firma, imagen u otra edición en la zona que se desplazaría.');
    }
  }
  // Solo se mueve texto sobre fondo blanco. Los píxeles de imágenes, líneas de
  // tablas, bordes y firmas que no coincidan con un cuadro de texto bloquean la inserción.
  const scale=view.view.scale*view.ratio,top=clamp(Math.floor(start*scale),0,canvas.height-1),bottom=clamp(Math.ceil((bodyBottom+delta)*scale),top+1,canvas.height),w=canvas.width,h=bottom-top;
  if(w*h>9000000)throw Error('Área demasiado grande para comprobar sus elementos.');
  const pixels=canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,top,w,h).data;
  const masks=boxes.filter(b=>b.baseline>baseline+.7&&b.baseline<=moving.at(-1).baseline+.7).map(b=>({x:Math.max(0,Math.floor((b.x-2.5)*scale)),r:Math.min(w,Math.ceil((b.right+2.5)*scale)),t:Math.floor((b.top-2)*scale)-top,b:Math.ceil((b.bottom+2)*scale)-top}));
  let unexpected=0;
  for(let y=0;y<h;y++){
    const spans=masks.filter(b=>y>=b.t&&y<=b.b);
    for(let x=0;x<w;x++){
      const i=(y*w+x)*4;if(pixels[i+3]<200||Math.min(pixels[i],pixels[i+1],pixels[i+2])>220)continue;
      if(!spans.some(b=>x>=b.x&&x<=b.r)&&++unexpected>4)throw Error('Hay elementos gráficos o texto fuera de la zona verificable. No se moverán para evitar daños.');
    }
  }
  return {root,shifts,start,end:bodyBottom,delta,baseline};
}
function validateMultiline(op,view,canvas,ops,ignoreId,layout){
  if(!multilineGeometry(op,view.base))return null;
  try{validateFreeMultiline(op,view,canvas,ops,ignoreId);return null;}
  catch(err){
    if(!layout)throw err;
    return flowPlanFor(op,view,canvas,ops,ignoreId,layout);
  }
}
// La vista previa desplaza una copia visual del tramo original. La exportación,
// en cambio, modifica las matrices Tm del texto nativo sin aplanar la página.
function displayFlowPlan(p){
  if(!p||p.rotation!==0||!state.view||state.view.id!==p.id||!p.flowLayout)return null;
  const active=inlineEditor?.pageId===p.id?inlineEditor:null;
  const draft=active?{...active.op,text:active.input.value,id:active.existingId}:null;
  const ops=p.ops.filter(o=>!active||o.id!==active.existingId);
  if(draft)ops.push(draft);
  const multi=ops.filter(o=>o.kind==='replace'&&String(o.text).includes('\n'));
  if(!multi.length)return null;
  const key=JSON.stringify(ops.map(o=>[o.id,o.nativeOffset,o.text,o.kind,o.x,o.y,o.w,o.h]));
  if(p.flowPreview?.view===state.view&&p.flowPreview.key===key)return p.flowPreview.plan;
  let plan=null;
  try{
    for(const o of multi){const q=validateMultiline(o,state.view,$('pdfCanvas'),ops,o.id,p.flowLayout);if(q){if(plan)throw Error('Una inserción por página');plan=q;}}
  }catch{plan=null;}
  p.flowPreview={view:state.view,key,plan};return plan;
}
function shiftedOp(op,plan){return plan&&op.y>=plan.start&&op.y<plan.end?{...op,y:op.y+plan.delta}:op;}
function paintFlow(ctx,pdfCanvas,plan,view,ratio=1){
  if(!plan||view.rotation!==0)return;
  const scale=view.scale*ratio,top=plan.start*scale,height=(plan.end-plan.start)*scale,shift=plan.delta*scale;
  ctx.resetTransform();ctx.fillStyle='#fff';ctx.fillRect(0,top,pdfCanvas.width,height+shift);
  ctx.drawImage(pdfCanvas,0,top,pdfCanvas.width,height,0,top+shift,pdfCanvas.width,height);
}

function multilineProblem(op,existingId){
  if(op.kind!=='replace'||!String(op.text).includes('\n')||!state.view||!page())return '';
  try{validateMultiline(op,state.view,$('pdfCanvas'),page().ops,existingId,page().flowLayout);return '';}
  catch(err){return err.message;}
}
async function validatePageMultiline(p){
  const candidates=p.ops.filter(op=>op.kind==='replace'&&String(op.text).includes('\n'));
  if(!candidates.length)return null;
  const {pdfPage,base}=await getView(p);
  const layout=await prepareFlowLayout(p,base,await pdfPage.getTextContent());
  const scale=Math.min(2,3000/Math.max(base.width,base.height));
  const view=pdfPage.getViewport({scale,rotation:pdfPage.rotate});
  const canvas=document.createElement('canvas');canvas.width=Math.ceil(view.width);canvas.height=Math.ceil(view.height);
  try{
    await pdfPage.render({canvas,viewport:view}).promise;
    let plan=null;for(const op of candidates){const q=validateMultiline(op,{base,view,ratio:1},canvas,p.ops,op.id,layout);if(q){if(plan)throw Error('Solo una inserción con desplazamiento por página.');plan=q;}}return plan;
  }finally{canvas.width=canvas.height=1;}
}

function finishInline(commit=false){
  const edit=inlineEditor;
  if(!edit)return;
  inlineEditor=null;
  const {input,op,existingId,pageId,original}=edit;
  const value=input.value;
  input.remove();
  const destination=state.pages.find(p=>p.id===pageId);
  if(!destination||!commit){drawOverlay();if(page())status(modeInfo[state.mode][1]);return;}
  let changed=false;
  if(existingId){
    const existing=destination.ops.find(o=>o.id===existingId);
    if(existing&&value!==original){
      recordUndo('Editar texto');
      if(!value&&existing.kind==='text'){destination.ops=destination.ops.filter(o=>o.id!==existingId);state.selection=null;}
      else{existing.text=value;state.selection=existingId;}
      changed=true;
    }else if(existing)state.selection=existingId;
  }else if((op.kind==='replace'&&value!==original)||(op.kind==='text'&&value.trim())){
    recordUndo(op.kind==='replace'?'Editar texto':'Agregar texto');
    const final={...op,text:value,id:uid()};
    destination.ops.push(final);
    if(page()?.id===pageId)state.selection=final.id;
    changed=true;
  }
  if(page()?.id===pageId){updateProperties();drawOverlay();
    const problem=multilineProblem({...op,text:value},state.selection||existingId);
    if(problem){status('Corrige esta edición antes de exportar: '+problem);toast(problem);}
    else status(modeInfo[state.mode][1]);}
  if(changed){clearExportResult();void refreshThumbs();}
}
// Ubica el cursor en el carácter más cercano al clic sin seleccionar todo el renglón.
function caretAtPoint(op,point){
  const text=String(op.text||'');
  if(!text||!point)return text.length;
  const lines=text.split('\n'),layouts=textLayout(op);
  const lineIndex=clamp(Math.floor((point.y-op.y)/lineStep(op)),0,lines.length-1);
  const str=lines[lineIndex],layout=layouts[lineIndex];
  const baseOffset=lines.slice(0,lineIndex).reduce((n,line)=>n+line.length+1,0);
  const x=point.x-op.x-layout.offset;
  if(x<=0)return baseOffset;
  if(x>=layout.width)return baseOffset+str.length;
  const chars=Array.from(str),positions=[0];
  for(const char of chars)positions.push(positions.at(-1)+char.length);
  let lo=0,hi=chars.length;
  const px=index=>lineMeasure(op,str.slice(0,positions[index])).width*layout.scale;
  while(hi-lo>1){const mid=(lo+hi)>>1;if(px(mid)<=x)lo=mid;else hi=mid;}
  const index=x-px(lo)<=px(hi)-x?lo:hi;
  return baseOffset+positions[index];
}
function beginInline(point,target=null,existing=null,freeStyle=null){
  clearExportResult();
  finishInline(true);
  if(!state.view||state.view.id!==page()?.id)return;
  const op=existing?{...existing}:makeInlineOperation(point,target,freeStyle);
  const input=document.createElement('textarea');
  input.rows=1;
  input.id='inlinePdfText';
  input.setAttribute('aria-label','Editar texto directamente en el PDF');
  input.setAttribute('autocomplete','off');input.spellcheck=false;input.wrap='off';
  input.value=op.text||'';
  Object.assign(input.style,{position:'absolute',left:'0',top:'0',zIndex:'5',boxSizing:'border-box',border:'none',
    outline:'none',borderRadius:'0',boxShadow:'none',resize:'none',overflow:'hidden',
    margin:'0',transformOrigin:'0 0',whiteSpace:'pre',letterSpacing:'normal',appearance:'none',display:'block'});
  inlineEditor={input,op,pageId:page().id,existingId:existing?.id||null,original:input.value};
  $('paper').append(input);
  state.selection=existing?.id||null;
  updateProperties();setStyleControls('side',op,op.sourceFont);drawOverlay();
  positionInline();
  const updateInline=()=>{
    if(inlineEditor?.input!==input)return;
    positionInline();drawOverlay();
    const problem=multilineProblem({...op,text:input.value},existing?.id);
    status(problem?'Corrige antes de exportar: '+problem:displayFlowPlan(page())?'Texto inferior desplazado · Ctrl+Enter: confirmar · Esc: cancelar':'Enter: nuevo renglón · Ctrl+Enter: confirmar · Esc: cancelar');
    const f=op.sourceFont;
    if(f&&op.kind==='replace')$('fontNote').textContent='Fuente original: '+f.name+'. Si faltan caracteres, se utilizará una fuente similar solo para ellos.';
  };
  input.addEventListener('input',updateInline);
  input.addEventListener('keydown',e=>{
    if(e.isComposing)return;
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();finishInline(false);}
    else if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();e.stopPropagation();finishInline(true);}
    else if(e.key==='Enter'){
      e.preventDefault();e.stopPropagation();
      const a=input.selectionStart??input.value.length,b=input.selectionEnd??a;
      const next=input.value.slice(0,a)+'\n'+input.value.slice(b);
      const problem=op.kind==='replace'?multilineProblem({...op,text:next},existing?.id):'';
      if(problem){status(problem);toast(problem);return;}
      input.value=next;input.setSelectionRange(a+1,a+1);updateInline();
    }
  });
  input.addEventListener('blur',()=>{if(inlineEditor?.input===input)finishInline(true);});
  input.addEventListener('pointerdown',e=>e.stopPropagation());
  status(op.kind==='replace'?'Editando · Enter: nuevo renglón · Ctrl+Enter: confirmar · Esc: cancelar':'Nuevo texto · Enter: nuevo renglón · Ctrl+Enter: confirmar · Esc: cancelar');
  input.focus({preventScroll:true});
  const caret=caretAtPoint(op,point);input.setSelectionRange(caret,caret);
}
async function onPointerDown(e){
  if(state.busy||!page()||!state.view||e.button!==0)return;
  const p=localPoint(e);if(!p)return;e.preventDefault();
  finishInline(true); const request=++inlineRequest,mode=state.mode;
  if(mode==='text'){const id=page().id,view=state.view,style=$('fontChoice').value&&$('fontChoice').value!=='auto'?null:await nearbyTextStyle(p);if(request!==inlineRequest||page()?.id!==id||state.view!==view||state.mode!=='text')return;beginInline(p,null,null,style);return;}
  if(mode==='replace'){
    const prior=hitOp(p);
    if(prior&&(prior.kind==='text'||prior.kind==='replace')){beginInline(p,null,prior);return;}
    try{
      const id=page().id,view=state.view,word=await findText(p);
      if(request!==inlineRequest||page()?.id!==id||state.mode!=='replace'||state.view!==view)return;
      if(!word){const style=await nearbyTextStyle(p);if(request!==inlineRequest||page()?.id!==id||state.mode!=='replace'||state.view!==view)return;beginInline(p,null,null,style);return;}
      const target=e.shiftKey&&word.word?word.word:word;
      beginInline(p,target);
    }catch(err){console.error(err);if(request===inlineRequest&&state.mode==='replace')beginInline(p);}
    return;
  }
  if(mode==='image'&&state.pendingImage){
    const image=state.pendingImage,ratio=image.naturalHeight/image.naturalWidth;
    let w=Math.min(mode==='image'?150:140,state.view.base.width-p.x);
    let h=w*ratio;if(h>state.view.base.height-p.y){h=state.view.base.height-p.y;w=h/ratio;}
    if(w<2||h<2){toast('Coloca la imagen un poco más hacia el centro.');return;}
    addOp({kind:'image',x:p.x,y:p.y,w,h,image});state.pendingImage=null;status('Imagen seleccionada · Arrastra las esquinas para redimensionar · Supr: eliminar');return;
  }
  if(mode==='select'){
    const current=selected(),handle=hitImageHandle(p,current);
    if(handle){
      gesture={mode:'resizeImage',op:current,handle,origin:{x:current.x,y:current.y,w:current.w,h:current.h},before:captureHistory(),moved:false,pointer:e.pointerId};
      $('editCanvas').setPointerCapture(e.pointerId);return;
    }
    const op=hitOp(p);selectOp(op);
    if(!op||op.kind==='replace')return;
    gesture={mode,op,start:p,origin:{x:op.x,y:op.y},before:captureHistory(),moved:false,pointer:e.pointerId};
  }else{
    state.draft={kind:mode,x:p.x,y:p.y,w:0,h:0};
    gesture={mode,start:p,pointer:e.pointerId};
  }
  $('editCanvas').setPointerCapture(e.pointerId);drawOverlay();
}
function onPointerMove(e){
  if(!gesture){
    if(state.mode==='select'&&state.view){
      const point=localPoint(e),h=point&&hitImageHandle(point,selected());
      if(h){const flip=normAngle(state.view.view.rotation)%180!==0;$('editCanvas').style.cursor=((h.sx===h.sy)!==flip)?'nwse-resize':'nesw-resize';}
      else $('editCanvas').style.cursor=point&&hitOp(point)?.kind==='image'?'move':'default';
    }
    return;
  }
  if(gesture.pointer!==e.pointerId)return;
  const p=localPoint(e);if(!p)return;
  if(gesture.mode==='resizeImage'){
    if(!gesture.moved)clearExportResult();
    resizeImageFromCorner(gesture.op,gesture.origin,gesture.handle,p,state.view.base,!!e.shiftKey);
    gesture.moved=true;$('opWidth').value=Math.round(gesture.op.w*10)/10;$('opHeight').value=Math.round(gesture.op.h*10)/10;
    status('Arrastra las esquinas para redimensionar · Mayús: ajuste libre');
  }else if(gesture.mode==='select'){
    if(!gesture.moved)clearExportResult();
    const {op,origin,start}=gesture;const b=bounds(op);
    op.x=clamp(origin.x+p.x-start.x,0,Math.max(0,state.view.base.width-b.w));
    op.y=clamp(origin.y+p.y-start.y,0,Math.max(0,state.view.base.height-b.h));gesture.moved=true;
  }else{
    const s=gesture.start;state.draft={kind:gesture.mode,x:Math.min(s.x,p.x),y:Math.min(s.y,p.y),w:Math.abs(s.x-p.x),h:Math.abs(s.y-p.y)};
  }
  drawOverlay();
}
function onPointerUp(e){
  if(!gesture||gesture.pointer!==e.pointerId)return;
  const g=gesture;gesture=null;
  if($('editCanvas').hasPointerCapture(e.pointerId))$('editCanvas').releasePointerCapture(e.pointerId);
  if(g.mode==='select'||g.mode==='resizeImage'){
    if(g.moved&&Object.keys(g.origin).some(k=>g.op[k]!==g.origin[k])){
      recordUndo(g.mode==='resizeImage'?'Cambiar tamaño de imagen':'Mover edición',g.before);
      updateProperties();void refreshThumbs();
    }
    drawOverlay();return;
  }
  const draft=state.draft;state.draft=null;
  if(draft&&draft.w>2&&draft.h>2)addOp(draft);else drawOverlay();
}
function onPointerCancel(){if(gesture?.mode==='resizeImage'||gesture?.mode==='select')Object.assign(gesture.op,gesture.origin);gesture=null;state.draft=null;updateProperties();drawOverlay();}
async function loadImage(file){
  if(!file)return;
  if(file.size>25*1024*1024){toast('Selecciona una imagen de menos de 25 MB.');return;}
  const url=URL.createObjectURL(file);
  try{
    const img=new Image();img.src=url;await img.decode();
    state.pendingImage=img;setMode('image');toast('Haz clic sobre la página para colocar la imagen.');
  }catch(e){toast('No se pudo abrir la imagen. Usa PNG, JPEG o WebP.');}
  finally{URL.revokeObjectURL(url);}
}
function signPosition(e){const c=$('signatureCanvas'),r=c.getBoundingClientRect();return [(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height];}
function clearSignature(){
  const c=$('signatureCanvas');c.getContext('2d').clearRect(0,0,c.width,c.height);signHasInk=false;
}
async function useSignature(){
  if(!signHasInk){toast('Dibuja una firma primero.');return;}
  const c=$('signatureCanvas'),ctx=c.getContext('2d');
  const pixels=ctx.getImageData(0,0,c.width,c.height).data;
  let x0=c.width,y0=c.height,x1=0,y1=0;
  for(let y=0;y<c.height;y++)for(let x=0;x<c.width;x++)if(pixels[(y*c.width+x)*4+3]>0){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);}
  if(x1<x0||y1<y0)return;
  const out=document.createElement('canvas');out.width=x1-x0+9;out.height=y1-y0+9;
  out.getContext('2d').drawImage(c,x0,y0,x1-x0+1,y1-y0+1,4,4,x1-x0+1,y1-y0+1);
  const img=new Image();img.src=out.toDataURL('image/png');await img.decode();
  state.pendingImage=img;$('signatureDialog').close();setMode('image');toast('Selecciona el punto donde quieres colocar la firma.');
}
// Edición nativa de texto. Se altera la secuencia de operadores de texto del
// PDF (Tj/TJ), conservando sus recursos de fuente, matrices y colores. Cuando
// no es posible verificar la codificación, no se exporta una corrección
// gráfica encubierta: se comunica qué texto no puede editarse nativamente.
const nativeIndexes=new WeakMap();
const toByteString=bytes=>{const pieces=[];for(let i=0;i<bytes.length;i+=32768)pieces.push(String.fromCharCode(...bytes.subarray(i,i+32768)));return pieces.join('');};
const fromByteString=str=>Uint8Array.from(str,c=>c.charCodeAt(0));
const normNative=str=>String(str||'').normalize('NFKC').replace(/\s+/gu,'');
const hexBytes=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();
const nativeError=message=>Object.assign(new Error(message),{userMessage:message});
function tokenizeContent(s){
  let i=0;const len=s.length;
  const white=c=>c!==undefined&&/[\x00\x09\x0a\x0c\x0d\x20]/.test(c);
  const delim=c=>c===undefined||white(c)||'()<>[]{}/%'.includes(c);
  function skip(){while(i<len){if(white(s[i]))i++;else if(s[i]==='%'){while(i<len&&s[i]!=='\r'&&s[i]!=='\n')i++;}else break;}}
  function token(depth=0){
    if(depth>30)throw Error('Contenido demasiado complejo');
    skip();if(i>=len)return null;const start=i,c=s[i++];
    if(c==='('){
      const bytes=[];let level=1;
      while(i<len&&level){
        let ch=s[i++];
        if(ch==='\\'){
          if(i>=len)break;ch=s[i++];
          const esc={n:10,r:13,t:9,b:8,f:12,'(':40,')':41,'\\':92};
          if(ch in esc){bytes.push(esc[ch]);continue;}
          if(ch==='\r'||ch==='\n'){if(ch==='\r'&&s[i]==='\n')i++;continue;}
          if(/[0-7]/.test(ch)){let code=ch;for(let j=0;j<2&&/[0-7]/.test(s[i]||'x');j++)code+=s[i++];bytes.push(parseInt(code,8)&255);continue;}
          bytes.push(ch.charCodeAt(0));continue;
        }
        if(ch==='('){level++;bytes.push(40);}
        else if(ch===')'){level--;if(level)bytes.push(41);}
        else if(ch==='\r'){if(s[i]==='\n')i++;bytes.push(10);}
        else bytes.push(ch.charCodeAt(0));
      }
      if(level)throw Error('Cadena PDF incompleta');
      return {type:'string',bytes:Uint8Array.from(bytes),start,end:i};
    }
    if(c==='<'&&s[i]!=='<'){
      let h='';while(i<len&&s[i]!=='>'){if(!white(s[i]))h+=s[i];i++;}if(s[i++]!=='>')throw Error('Cadena hex incompleta');
      if(!/^[0-9a-f]*$/i.test(h))throw Error('Cadena hex inválida');if(h.length%2)h+='0';
      return {type:'string',bytes:Uint8Array.from(h.match(/../g)||[],x=>parseInt(x,16)),start,end:i};
    }
    if(c==='['||(c==='<'&&s[i]==='<')){
      const dict=c==='<';if(dict)i++;
      const values=[];
      while(true){skip();if(i>=len)throw Error('Array PDF incompleto');
        if(!dict&&s[i]===']'){i++;break;}
        if(dict&&s[i]==='>'&&s[i+1]==='>'){i+=2;break;}
        values.push(token(depth+1));
      }
      return {type:dict?'dict':'array',values,start,end:i};
    }
    if(c==='/'){while(!delim(s[i]))i++;return {type:'name',value:s.slice(start,i),start,end:i};}
    if(']>){}'.includes(c))throw Error('Delimitador PDF inesperado');
    while(!delim(s[i]))i++;
    const value=s.slice(start,i);
    return {type:/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)?'num':'word',value:/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)?Number(value):value,start,end:i};
  }
  const out=[];let t;
  while((t=token())){
    if(t.type==='word'&&t.value==='BI'){
      const start=t.start,header=[];let h;
      while((h=token())&&!(h.type==='word'&&h.value==='ID')){
        header.push(h);if(header.length>200)throw Error('Cabecera de imagen en línea no verificable');
      }
      if(!h)throw Error('Imagen en línea incompleta');
      if(s[i]==='\r'&&s[i+1]==='\n')i+=2;else if(white(s[i]))i++;
      const dataStart=i;
      const attrs={};for(let k=0;k+1<header.length;k++)if(header[k].type==='name')attrs[header[k].value]=header[k+1].value;
      const filter=attrs['/F']??attrs['/Filter'];
      // ASCII85/ASCIIHex tienen un delimitador inequívoco del flujo interno.
      let search=dataStart;
      if(filter==='/A85'||filter==='/ASCII85Decode'){const n=s.indexOf('~>',dataStart);if(n>=0)search=n+2;}
      else if(filter==='/AHx'||filter==='/ASCIIHexDecode'){const n=s.indexOf('>',dataStart);if(n>=0)search=n+1;}
      const endRe=/[\x00\x09\x0a\x0c\x0d\x20]EI(?=[\x00\x09\x0a\x0c\x0d\x20]|$)/g;
      endRe.lastIndex=Math.max(dataStart-1,search-1);
      const end=endRe.exec(s);
      if(!end)throw Error('No se pudo delimitar la imagen en línea');
      i=end.index+3;out.push({type:'word',value:'INLINE_IMAGE',start,end:i});continue;
    }
    out.push(t);
  }
  return out;
}
function parseNativeTextOps(content){
  const raw=[],tokens=tokenizeContent(content);let args=[],inText=false,ts={font:'',fontSize:1,tc:0,tw:0,tr:0,rise:0,ctmIdentity:true,tm:null,clips:[],unsafeClip:false},stack=[],pathRect=null,pathComplex=false;
  for(const t of tokens){
    if(t.type!=='word'||t.value==='true'||t.value==='false'||t.value==='null'){args.push(t);continue;}
    const op=t.value;
    if(op==='q')stack.push({...ts});
    else if(op==='Q'){if(stack.length)ts=stack.pop();}
    else if(op==='cm'&&args.length>=6){
      const m=args.slice(-6).map(t=>Number(t.value));if(m.some((n,i)=>Math.abs(n-[1,0,0,1,0,0][i])>1e-7))ts.ctmIdentity=false;
    }
    else if(op==='re'&&args.length>=4){
      if(pathRect||pathComplex)pathComplex=true;
      else pathRect=args.slice(-4).map(t=>Number(t.value));
    }
    else if(['m','l','c','v','y','h'].includes(op))pathComplex=true;
    else if(op==='W'||op==='W*'){
      if(pathComplex||!pathRect||!ts.ctmIdentity||pathRect.some(v=>!Number.isFinite(v)))ts.unsafeClip=true;
      else ts.clips=[...ts.clips,pathRect];
    }
    else if(['n','S','s','f','F','f*','B','B*','b','b*'].includes(op)){pathRect=null;pathComplex=false;}
    else if(op==='BT'){inText=true;ts.tm=null;}
    else if(op==='ET'){inText=false;ts.tm=null;}
    else if(op==='Tm'&&inText&&args.length>=6){
      const a=args.slice(-6),m=a.map(t=>Number(t.value));
      ts.tm=a.every(t=>t.type==='num')&&m[0]>0&&m[3]>0&&Math.abs(m[1])<1e-8&&Math.abs(m[2])<1e-8?{x:m[4],y:m[5],d:m[3],start:a[5].start,end:a[5].end}:null;
    }
    else if(['Td','TD','T*'].includes(op))ts.tm=null;
    else if(op==='Tf'&&args.length>=2){ts.font=args.at(-2).value;ts.fontSize=Math.abs(Number(args.at(-1).value))||1;}
    else if(op==='Tc')ts.tc=Number(args.at(-1)?.value)||0;
    else if(op==='Tw')ts.tw=Number(args.at(-1)?.value)||0;
    else if(op==='Tr')ts.tr=Number(args.at(-1)?.value)||0;
    else if(op==='Ts')ts.rise=Number(args.at(-1)?.value)||0;
    else if(op==='Do'&&args.at(-1)?.type==='name'){
      raw.push({kind:'form',name:args.at(-1).value});
    }
    else if(inText&&['Tj','TJ',"'",'"'].includes(op)){
      const operand=args.at(-1),parts=op==='TJ'?operand?.type==='array'?operand.values:null:operand?.type==='string'?[operand]:null;
      if(!parts||parts.some(t=>!['string','num'].includes(t.type)))throw Error('Operador de texto no compatible');
      if(op==='"'){
        if(args.length<3||args.at(-3).type!=='num'||args.at(-2).type!=='num')throw Error('Operador de texto inválido');
        ts.tw=Number(args.at(-3).value);ts.tc=Number(args.at(-2).value);
      }
      const bytes=Uint8Array.from(parts.filter(t=>t.type==='string').flatMap(t=>Array.from(t.bytes)));
      raw.push({kind:'text',op,...ts,bytes,parts,start:op==='"'?args.at(-3).start:operand.start,end:t.end});
    }
    args=[];
  }
  return raw;
}
function originalPageContent(p){
  const {PDFArray,PDFRawStream,decodePDFRawStream}=PDFLib;
  const src=p.source.libDoc,contents=src.getPages()[p.index].node.Contents();
  if(!contents)return '';
  const streams=contents instanceof PDFArray?Array.from({length:contents.size()},(_,i)=>src.context.lookup(contents.get(i))):[contents];
  return streams.map(stream=>{
    if(!(stream instanceof PDFRawStream))throw Error('Flujo de contenido no compatible');
    return toByteString(decodePDFRawStream(stream).decode());
  }).join('\n');
}

const pdfName=value=>PDFLib.PDFName.of(String(value).replace(/^\//,''));
const pdfDict=(dict,key)=>dict?.lookupMaybe(pdfName(key),PDFLib.PDFDict);
function collectPageRaw(p){
  const src=p.source.libDoc,rootPage=src.getPages()[p.index],uses=new Map(),raw=[];
  const root={path:[],content:originalPageContent(p),resources:rootPage.node.Resources(),shared:false};
  const containers=[root];
  function visit(container,active){
    if(container.path.length>12)throw Error('Formularios PDF demasiado anidados');
    for(const entry of parseNativeTextOps(container.content)){
      if(entry.kind==='text'){if(entry.bytes.length)raw.push({...entry,container});continue;}
      const objects=pdfDict(container.resources,'XObject');
      const stream=objects?.lookup(pdfName(entry.name));
      if(!(stream instanceof PDFLib.PDFRawStream)||String(stream.dict.lookup(pdfName('Subtype')))!=='/Form')continue;
      if(active.has(stream))throw Error('Formulario PDF circular');
      uses.set(stream,(uses.get(stream)||0)+1);
      const child={path:[...container.path,entry.name],content:toByteString(PDFLib.decodePDFRawStream(stream).decode()),resources:pdfDict(stream.dict,'Resources')||container.resources,stream,shared:false};
      containers.push(child);visit(child,new Set([...active,stream]));
    }
  }
  visit(root,new Set());
  for(const c of containers)if(c.stream&&uses.get(c.stream)>1)c.shared=true;
  return {root,raw,containers};
}
function copiedForm(copy,container){
  let resources=copy.node.Resources(),stream=null,objects=null,key=null,ref=null;
  for(const name of container.path){
    key=pdfName(name);objects=pdfDict(resources,'XObject');ref=objects?.get(key);stream=objects?.lookup(key);
    if(!(stream instanceof PDFLib.PDFRawStream))throw Error('No se pudo localizar el formulario copiado');
    resources=pdfDict(stream.dict,'Resources')||resources;
  }
  return {resources,stream,objects,key,ref};
}
function addNativeFontResource(output,copy,container,font){
  if(!container.path.length)return copy.node.newFontDictionary('FEdit',font.ref).toString();
  const {resources}=copiedForm(copy,container);
  if(!resources)throw Error('Formulario sin recursos tipográficos');
  let fonts=pdfDict(resources,'Font');
  if(!fonts){fonts=output.context.obj({});resources.set(pdfName('Font'),fonts);}
  const name=fonts.uniqueKey('FEdit');fonts.set(name,font.ref);return name.toString();
}
function replaceContainerContent(output,copy,container,content){
  const replacement=output.context.flateStream(fromByteString(content));
  if(!container.path.length){const ref=output.context.register(replacement);copy.node.set(pdfName('Contents'),output.context.obj([ref]));return;}
  const {stream,objects,key,ref}=copiedForm(copy,container);
  for(const [k,v] of stream.dict.entries())if(!['/Length','/Filter','/DecodeParms','/DL'].includes(k.toString()))replacement.dict.set(k,v);
  if(ref instanceof PDFLib.PDFRef)output.context.assign(ref,replacement);
  else objects.set(key,output.context.register(replacement));
}
// Las cadenas originales y los glifos de PDF.js se verifican byte por byte.
// El espaciado se obtiene de los operandos originales, no de una lista de
// dibujo que PDF.js puede haber simplificado o combinado.
function matchRawGlyphs(raw,visible){
  const glyphs=visible.flatMap(v=>v.sequence.filter(x=>typeof x==='object').map(g=>({g,fontID:v.fontID})));
  const boundary=new Set([0]);let total=0;
  for(const v of visible){total+=v.sequence.filter(x=>typeof x==='object').length;boundary.add(total);}
  const matches=[];let pos=0;
  for(const r of raw){
    const candidates=[];
    for(const len of [1,2,3,4]){
      if(r.bytes.length%len||r.parts.some(t=>t.type==='string'&&t.bytes.length%len))continue;
      const count=r.bytes.length/len,items=glyphs.slice(pos,pos+count);
      if(items.length!==count||!items.length||items.some(x=>x.fontID!==items[0].fontID))continue;
      const match=verifyGlyphBytes(r.bytes,items.map(x=>x.g));if(!match)continue;
      const gaps=Array.from({length:count+1},()=>[]);let at=0;
      for(const t of r.parts){if(t.type==='num')gaps[at].push(t.value);else at+=t.bytes.length/len;}
      candidates.push({fontID:items[0].fontID,glyphs:items.map(x=>x.g),matched:match,gaps,end:pos+count,boundary:boundary.has(pos+count)});
    }
    const best=candidates.length===1?candidates[0]:candidates.filter(c=>c.boundary).length===1?candidates.find(c=>c.boundary):null;
    if(!best)throw Error('No se pudo verificar la codificación de un fragmento (operador '+(matches.length+1)+')');
    matches.push(best);pos=best.end;
  }
  if(pos!==glyphs.length)throw Error('La página contiene '+(glyphs.length-pos)+' glifos fuera de los flujos verificables');
  return matches;
}

function flattenTextArgs(args){
  const out=[];
  function visit(x){if(Array.isArray(x))x.forEach(visit);else if(typeof x==='number'||x&&typeof x.originalCharCode==='number')out.push(x);}
  visit(args);return out;
}
function nativeFontGlyphs(page,fontID){
  try{return page.commonObjs.has(fontID)?page.commonObjs.get(fontID):null;}catch{return null;}
}
function verifyGlyphBytes(raw,glyphs){
  const n=glyphs.length;
  if(!n)return raw.length===0?{length:1,bytes:[]}:null;
  if(raw.length%n)return null;
  const length=raw.length/n;
  if(![1,2,3,4].includes(length))return null;
  const bytes=[];
  for(let i=0;i<n;i++){
    let code=0;const b=raw.slice(i*length,(i+1)*length);
    for(const x of b)code=code*256+x;
    if(code!==glyphs[i].originalCharCode)return null;
    bytes.push(b);
  }
  return {length,bytes};
}
function codeBytes(code,length){
  if(!Number.isSafeInteger(code)||code<0||code>=256**length)return null;
  const arr=new Uint8Array(length);
  for(let i=length-1;i>=0;i--){arr[i]=code%256;code=Math.floor(code/256);}
  return arr;
}
function buildNativeIndex(p){
  if(nativeIndexes.has(p))return nativeIndexes.get(p);
  const pending=(async()=>{
    const {root,raw,containers}=collectPageRaw(p),pdfPage=await p.source.doc.getPage(p.index+1);
    const list=await pdfPage.getOperatorList({annotationMode:pdfjs.AnnotationMode.DISABLE});
    let fontID=null;const stack=[],visible=[];
    for(let i=0;i<list.fnArray.length;i++){
      const fn=list.fnArray[i],args=list.argsArray[i];
      if(fn===pdfjs.OPS.save||fn===pdfjs.OPS.paintFormXObjectBegin)stack.push(fontID);
      else if(fn===pdfjs.OPS.restore||fn===pdfjs.OPS.paintFormXObjectEnd)fontID=stack.length?stack.pop():null;
      else if(fn===pdfjs.OPS.setFont)fontID=args?.[0];
      else if([pdfjs.OPS.showText,pdfjs.OPS.showSpacedText,pdfjs.OPS.nextLineShowText,pdfjs.OPS.nextLineSetSpacingShowText].includes(fn)){
        visible.push({fontID,sequence:flattenTextArgs(args)});
      }
    }
    const matches=matchRawGlyphs(raw,visible);
    const fonts=new Map(),operations=[];
    let normalized='',positions=[];
    for(let i=0;i<raw.length;i++){
      const r=raw[i],v=matches[i],{glyphs,matched,gaps}=v;
      const fontKey=v.fontID+'|'+matched.length;
      if(!fonts.has(fontKey))fonts.set(fontKey,{fontID:v.fontID,length:matched.length,map:new Map(),obj:nativeFontGlyphs(pdfPage,v.fontID)});
      const font=fonts.get(fontKey);
      const actual=glyphs.map((g,k)=>{
        const unicode=String(g.unicode||''),bytes=matched.bytes[k],width=Number(g.width)||0;
        if(Array.from(unicode).length===1&&!font.map.has(unicode))font.map.set(unicode,{bytes,width,isSpace:g.isSpace});
        const chunk=normNative(unicode);
        for(let j=0;j<chunk.length;j++)positions.push({op:i,glyph:k,first:j===0,last:j===chunk.length-1});
        normalized+=chunk;
        return {...g,bytes,width,unicode};
      });
      operations.push({...r,resourceFont:r.font,font,actual,gaps,index:i});
    }
    for(const f of fonts.values()){
      const obj=f.obj,map=obj?.toUnicode?._map;
      if(map&&obj.toFontChar){
        for(const key of Object.keys(map)){
          const ch=map[key],code=Number(key),width=Number(obj.widths?.[key]);
          if(typeof ch!=='string'||Array.from(ch).length!==1||f.map.has(ch)||obj.toFontChar[key]===undefined||!Number.isFinite(width))continue;
          const bytes=codeBytes(code,f.length);if(bytes)f.map.set(ch,{bytes,width,isSpace:code===32});
        }
      }
      // Fuentes estándar WinAnsi no incrustadas (Helvetica / Times / Courier):
      // los caracteres latinos definidos por la codificación sí están disponibles.
      if(f.length===1&&obj?.missingFile&&/helvetica|arial|times|courier/i.test(obj.name||'')){
        let family=/times/i.test(obj.name)?'Times':/courier/i.test(obj.name)?'Courier':'Helvetica';
        let face=family==='Times'?(obj.bold?(obj.italic?'Times-BoldItalic':'Times-Bold'):(obj.italic?'Times-Italic':'Times-Roman')):family+(obj.bold?(obj.italic?'-BoldOblique':'-Bold'):(obj.italic?'-Oblique':''));
        try{
          const emb=PDFLib.StandardFontEmbedder.for(face);
          const encodingName=obj.defaultEncoding;
          for(let code=32;code<=255;code++){
            const ch=map?.[code];if(typeof ch!=='string'||Array.from(ch).length!==1||f.map.has(ch))continue;
            const bytes=codeBytes(code,1);const width=emb.widthOfTextAtSize(ch,1000);
            if(bytes&&Number.isFinite(width))f.map.set(ch,{bytes,width,isSpace:code===32});
          }
        }catch{}
      }
    }
    const extracted=await pdfPage.getTextContent();
    const sameOrder=normNative(extracted.items.map(item=>item.str||'').join(''))===normalized;
    return {content:root.content,root,containers,operations,normalized,positions,sameOrder};
  })();
  nativeIndexes.set(p,pending);
  return pending;
}
function locateNative(index,op){
  const text=normNative(op.nativeOriginal??op.text);
  if(!text)throw Error('Texto original vacío');
  let start=-1;
  if(index.sameOrder&&Number.isInteger(op.nativeOffset)&&index.normalized.slice(op.nativeOffset,op.nativeOffset+text.length)===text)start=op.nativeOffset;
  else{
    const first=index.normalized.indexOf(text);
    if(first<0||index.normalized.indexOf(text,first+1)!==-1)throw Error('No se puede identificar un fragmento único');
    start=first;
  }
  const end=start+text.length,head=index.positions[start],tail=index.positions[end-1];
  if(!head?.first||!tail?.last)throw Error('Selección corta un glifo combinado');
  const parts=[];
  for(let n=head.op;n<=tail.op;n++){
    const native=index.operations[n],a=n===head.op?head.glyph:0,b=n===tail.op?tail.glyph+1:native.actual.length;
    if(a===b)continue;
    if(native.tr>=3)throw Error('Texto invisible o de recorte no compatible');
    if(native.container.shared)throw Error('Este texto pertenece a un formulario reutilizado varias veces; editarlo afectaría otras ubicaciones');
    parts.push({native,a,b});
  }
  // Solo se une texto de la misma fuente y tamaño para no sustituir
  // accidentalmente negritas, cursivas o fuentes diferentes.
  if(!parts.length||parts.some(z=>z.native.container!==parts[0].native.container||z.native.font!==parts[0].native.font||Math.abs(z.native.fontSize-parts[0].native.fontSize)>.01))throw Error('Renglón con fuentes distintas');
  return parts;
}
function glyphAdvance(native,g){
  return g.width+1000*(native.tc+(g.isSpace?native.tw:0))/native.fontSize;
}
const nativeFontName=font=>String(font.obj?.name||font.obj?.systemFontInfo?.baseFontName||'').replace(/^[A-Z]{6}\+/,'').toLowerCase();
function substituteFace(font,op){
  const label=(nativeFontName(font)+' '+(op.sourceFont?.family||'')).toLowerCase();
  const bold=!!(font.obj?.bold||op.bold||/bold|black|heavy|demi/.test(label));
  const italic=!!(font.obj?.italic||op.italic||/italic|oblique/.test(label));
  const family=/courier|mono|consolas/.test(label)?'Courier':/times|serif|cambria|georgia|garamond/.test(label)&&!/sans/.test(label)?'Times':'Helvetica';
  return family==='Times'?(bold?(italic?'Times-BoldItalic':'Times-Bold'):(italic?'Times-Italic':'Times-Roman')):family+(bold?(italic?'-BoldOblique':'-Bold'):(italic?'-Oblique':''));
}
async function encodeNative(text,native,op,index,output,copy,fallbacks,report){
  const chars=Array.from(text);
  if(chars.some(c=>c==='\n'||c==='\r'))throw Error('Un renglón nativo no admite saltos de línea nuevos');
  const glyphs=[],name=nativeFontName(native.font);
  for(const c of chars){
    const existing=native.font.map.get(c);
    if(existing){glyphs.push(existing);continue;}
    // Reutiliza otro subconjunto de la misma fuente exacta, si existe.
    const same=name&&index.operations.find(o=>o.container===native.container&&o.font!==native.font&&nativeFontName(o.font)===name&&o.font.map.has(c)&&o.resourceFont);
    if(same){
      glyphs.push({...same.font.map.get(c),resource:same.resourceFont});continue;
    }
    // Solo los caracteres ausentes se escriben con una fuente estándar similar.
    // Se conserva el texto vectorial y se restaura la fuente original después.
    const face=substituteFace(native.font,op);
    const key=JSON.stringify(native.container.path)+'|'+face;
    if(!fallbacks.has(key)){
      const pdffont=await output.embedFont(face);
      const resource=addNativeFontResource(output,copy,native.container,pdffont);
      fallbacks.set(key,{pdffont,resource});
    }
    const {pdffont,resource}=fallbacks.get(key);
    try{
      glyphs.push({bytes:pdffont.encodeText(c).asBytes(),width:pdffont.widthOfTextAtSize(c,1000),isSpace:c===' ',resource});
      report.substituted++;
    }catch{throw Error('No hay una fuente compatible con el carácter «'+c+'»');}
  }
  return glyphs;
}
function spanAdvance(native,a,b){
  let n=0;
  for(let i=a;i<b;i++){n+=glyphAdvance(native,native.actual[i]);if(i>a)n-=native.gaps[i].reduce((x,y)=>x+y,0);}
  return n;
}
function nativeNumber(n){return Math.abs(n)<.0001?'0':String(Math.round(n*10000)/10000);}
function renderNativeOp(native,replacements){
  const parts=[],commands=[];let bytes=[],activeResource=native.resourceFont;
  const flush=()=>{if(bytes.length){parts.push('<'+hexBytes(bytes)+'>');bytes=[];}};
  const flushTJ=()=>{flush();if(parts.length){commands.push('['+parts.join(' ')+'] TJ');parts.length=0;}};
  const selectFont=resource=>{
    const target=resource||native.resourceFont;
    if(target!==activeResource){flushTJ();commands.push(target+' '+nativeNumber(native.fontSize)+' Tf');activeResource=target;}
  };
  const number=n=>{if(Math.abs(n)>.0001){flush();parts.push(nativeNumber(n));}};
  const appendGlyph=g=>{selectFont(g.resource);bytes.push(...g.bytes);};
  const sorted=[...replacements].sort((a,b)=>a.a-b.a);
  let cursor=0;
  for(const r of sorted){
    if(r.a<cursor)throw Error('Dos correcciones se superponen en el mismo texto');
    for(;cursor<r.a;cursor++){native.gaps[cursor].forEach(number);appendGlyph(native.actual[cursor]);}
    native.gaps[cursor].forEach(number);
    const old=spanAdvance(native,r.a,r.b),next=r.glyphs.reduce((sum,g)=>sum+glyphAdvance(native,g),0);
    let offset=r.align==='right'?old-next:r.align==='center'?(old-next)/2:0;
    if(!r.glyphs.length)offset=0;
    if(r.keepOriginal){
      for(let i=r.a;i<r.b;i++){if(i>r.a)native.gaps[i].forEach(number);appendGlyph(native.actual[i]);}
    }else{
      number(-offset);
      for(const g of r.glyphs)appendGlyph(g);
    }
    selectFont(native.resourceFont);
    if(r.extra?.length){
      number(r.keepOriginal?old:next+offset); // vuelve al comienzo de este tramo
      flushTJ();
      for(let k=0;k<r.extra.length;k++){
        const glyphs=r.extra[k],advance=glyphs.reduce((sum,g)=>sum+glyphAdvance(native,g),0);
        const shift=r.align==='right'?r.lineWidth-advance:r.align==='center'?(r.lineWidth-advance)/2:0;
        commands.push(nativeNumber(native.rise-(k+1)*r.riseStep)+' Ts');
        number(-shift);for(const g of glyphs)appendGlyph(g);selectFont(native.resourceFont);
        number(advance+shift);flushTJ(); // retorna al punto inicial con el mismo avance
      }
      commands.push(nativeNumber(native.rise)+' Ts'); // restaura altura original
      number(-old); // deja el cursor donde habría terminado el texto anterior
    }else{
      // Preserva el avance de la operación original para no desplazar otros elementos.
      number(next+offset-old);
    }
    cursor=r.b;
  }
  for(;cursor<native.actual.length;cursor++){native.gaps[cursor].forEach(number);appendGlyph(native.actual[cursor]);}
  native.gaps[native.actual.length].forEach(number);selectFont(native.resourceFont);flushTJ();
  const prefix=native.op==="'"?'T* ':native.op==='"'?nativeNumber(native.tw)+' Tw '+nativeNumber(native.tc)+' Tc T* ':'';
  return prefix+(commands.join(' ')||'[] TJ');
}
async function applyNativeEdits(p,output,copy,report,flow=null){
  const corrections=p.ops.filter(op=>op.kind==='replace');
  if(!corrections.length)return;
  let index;
  try{index=await buildNativeIndex(p);}catch(err){console.warn('Verificación nativa:',err);throw nativeError('No se pudo verificar el texto: '+err.message+'. Conserva el original o envía este detalle para ampliar la compatibilidad.');}
  const grouped=new Map(),fallbacks=new Map();
  for(const op of corrections){
    try{
      const parts=locateNative(index,op);
      const lines=String(op.text).split('\n'),front=parts[0].native;
      const keepOriginal=lines.length>1&&parts.length===1&&lines[0]===op.nativeOriginal;
      const encoded=[];
      for(let k=0;k<lines.length;k++)encoded.push(k===0&&keepOriginal?[]:await encodeNative(lines[k],front,op,index,output,copy,fallbacks,report));
      let extraConfig={};
      if(lines.length>1){
        if(!op.coverW||!op.fontSize||!Number.isFinite(op.horizontalScale))throw Error('No se pudo verificar la geometría del renglón original.');
        // Comprobación del ancho vectorial real, además de la comprobación visual.
        const maxWidth=(op.coverW-(op.insetX||0)*2)/op.fontSize/op.horizontalScale*1000;
        const nativeWidths=encoded.map(glyphs=>glyphs.reduce((sum,g)=>sum+glyphAdvance(front,g),0));
        if(nativeWidths.some(w=>w>maxWidth+40))throw Error('El texto es más ancho que el renglón original. Divídelo en más líneas.');
        extraConfig={keepOriginal,extra:encoded.slice(1),riseStep:front.fontSize*lineStep(op)/op.fontSize,lineWidth:maxWidth};
      }
      for(let i=0;i<parts.length;i++){
        const r=parts[i],patch={a:r.a,b:r.b,glyphs:i===0?encoded[0]:[],align:parts.length===1?op.align:'left',...(i===0?extraConfig:{})};
        if(!grouped.has(r.native.index))grouped.set(r.native.index,[]);
        grouped.get(r.native.index).push(patch);
      }
    }catch(err){throw nativeError('No se pudo editar nativamente «'+String(op.nativeOriginal||op.text).slice(0,55)+'»: '+err.message+'. No se imprimirá una capa encima.');}
  }
  const byContainer=new Map();
  for(const [i,patches] of grouped){
    const native=index.operations[i],container=native.container;
    if(!byContainer.has(container))byContainer.set(container,[]);
    byContainer.get(container).push({native,patches});
  }
  if(flow&&!byContainer.has(flow.root))byContainer.set(flow.root,[]);
  try{
    // Primero los formularios profundos, después el contenido principal.
    for(const [container,edits] of [...byContainer].sort((a,b)=>b[0].path.length-a[0].path.length)){
      let content=container.content;
      const updates=edits.map(({native,patches})=>({start:native.start,end:native.end,value:renderNativeOp(native,patches)}));
      if(flow&&container===flow.root)for(const shift of flow.shifts)updates.push({start:shift.start,end:shift.end,value:nativeNumber(shift.value)});
      for(const edit of updates.sort((a,b)=>b.start-a.start))content=content.slice(0,edit.start)+edit.value+content.slice(edit.end);
      replaceContainerContent(output,copy,container,content);
    }
  }catch(err){throw nativeError('No se pudo aplicar la edición: '+err.message+'.');}
}


async function appendFreeText(p,output,copy,op,base,report){
  if(!String(op.text||'').trim())return;
  let native=null,index=null;
  if((op.fontChoice||'auto')==='auto'&&op.nativeFontID&&op.sourceFont&&!!op.bold===!!op.sourceFont.bold&&!!op.italic===!!op.sourceFont.italic){
    try{index=await buildNativeIndex(p);native=index.operations.find(n=>n.container===index.root&&n.font.fontID===op.nativeFontID&&n.resourceFont&&!n.font.obj?.isType3Font&&!n.font.obj?.vertical)||null;}catch{}
  }
  const fallbacks=new Map(),lines=String(op.text).replace(/\r\n?/g,'\n').split('\n'),cmd=['q','BT','0 Tc 0 Tw 100 Tz 0 Ts 0 Tr'];
  const rgb=/^#([0-9a-f]{6})$/i.exec(op.color||'');
  const color=rgb?rgb[1].match(/../g).map(x=>parseInt(x,16)/255):[0,0,0];cmd.push(color.map(nativeNumber).join(' ')+' rg');
  let fallback=null;
  if(!native){
    const family=(op.fontChoice||'auto')==='auto'?op.sourceFont?.family:op.fontChoice;
    const face=substituteFace({obj:null},{...op,sourceFont:{family:family||'Arial'}});
    const f=await output.embedFont(face),resource=copy.node.newFontDictionary('FNew',f.ref).toString();
    fallback={f,resource};
    if(op.sourceFont&&/^(auto)?$/i.test(op.fontChoice||'auto')&&!/^(Helvetica|Arial|Times|Times New Roman|Courier New|Courier)$/i.test(family||''))report.substituted+=Array.from(op.text.replace(/\n/g,'')).length;
  }
  for(let i=0;i<lines.length;i++){
    const text=lines[i];if(!text)continue;
    const baseline=op.y+(op.baselineOffset??op.fontSize*.92)+i*lineStep(op),x=op.x+(op.insetX??.5);
    if(baseline>base.height||x>=base.width)throw nativeError('El texto nuevo sale del área de la página; muévelo o reduce su tamaño.');
    const [px,py]=base.convertToPdfPoint(x,baseline),[xx,xy]=base.convertToPdfPoint(x+1,baseline),[yx,yy]=base.convertToPdfPoint(x,baseline+1);
    cmd.push([xx-px,xy-py,px-yx,py-yy,px,py].map(nativeNumber).join(' ')+' Tm');
    if(native){
      const glyphs=await encodeNative(text,native,op,index,output,copy,fallbacks,report);
      const width=glyphs.reduce((a,g)=>a+g.width,0)*op.fontSize/1000;
      if(x+width>base.width+.5)throw nativeError('El texto nuevo supera el borde derecho; divídelo con Enter.');
      let resource=null,bytes=[];
      const flush=()=>{if(bytes.length){cmd.push('<'+hexBytes(bytes)+'> Tj');bytes=[];}};
      for(const g of glyphs){const r=g.resource||native.resourceFont;if(r!==resource){flush();resource=r;cmd.push(r+' '+nativeNumber(op.fontSize)+' Tf');}bytes.push(...g.bytes);}
      flush();
    }else{
      try{
        if(x+fallback.f.widthOfTextAtSize(text,op.fontSize)>base.width+.5)throw nativeError('El texto nuevo supera el borde derecho; divídelo con Enter.');
        cmd.push(fallback.resource+' '+nativeNumber(op.fontSize)+' Tf',fallback.f.encodeText(text).toString()+' Tj');
      }catch(err){throw nativeError(err.userMessage||'La fuente seleccionada no admite algún carácter del texto nuevo.');}
    }
  }
  cmd.push('ET','Q');
  copy.node.addContentStream(output.context.register(output.context.flateStream(fromByteString(cmd.join('\n')))));
}

async function makePdf(pages,report={substituted:0}){
  const output=await PDFDocument.create();
  for(const p of pages){
    const [copy]=await output.copyPages(p.source.libDoc,[p.index]);output.addPage(copy);
    try{const flow=await validatePageMultiline(p);await applyNativeEdits(p,output,copy,report,flow);}catch(err){throw nativeError('Página '+(pages.indexOf(p)+1)+': '+(err.userMessage||err.message));}
    const otherOps=p.ops.filter(op=>op.kind!=='replace');
    if(otherOps.length){
      const {base}=await getView(p);
      // Las correcciones tipográficas ocupan pocos puntos. Renderizar cada
      // región a alta resolución evita que el texto pequeño quede pixelado.
      for(const op of otherOps){
        if(op.kind==='text'){await appendFreeText(p,output,copy,op,base,report);continue;}
        const b=bounds(op),padding=op.kind==='text'||op.kind==='replace'?1.1:.4;
        const left=clamp(b.x-padding,0,base.width),top=clamp(b.y-padding,0,base.height);
        const right=clamp(b.x+b.w+padding,left,base.width),bottom=clamp(b.y+b.h+padding,top,base.height);
        const w=right-left,h=bottom-top;if(w<=0||h<=0)continue;
        const maxScale=op.kind==='replace'||op.kind==='text'?9:4;
        const scale=Math.max(.35,Math.min(maxScale,4800/Math.max(w,h),Math.sqrt(14000000/(w*h))));
        const c=document.createElement('canvas');c.width=Math.max(1,Math.ceil(w*scale));c.height=Math.max(1,Math.ceil(h*scale));
        const ctx=c.getContext('2d');
        ctx.setTransform(scale,0,0,scale,-left*scale,-top*scale);
        drawOp(ctx,op);
        const png=await new Promise((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error('No se pudo crear capa de edición')),'image/png'));
        const image=await output.embedPng(await png.arrayBuffer());
        const bl=base.convertToPdfPoint(left,top+c.height/scale),br=base.convertToPdfPoint(left+c.width/scale,top+c.height/scale);
        const tl=base.convertToPdfPoint(left,top);
        const angle=Math.atan2(br[1]-bl[1],br[0]-bl[0])*180/Math.PI;
        copy.drawImage(image,{x:bl[0],y:bl[1],width:Math.hypot(br[0]-bl[0],br[1]-bl[1]),height:Math.hypot(tl[0]-bl[0],tl[1]-bl[1]),rotate:degrees(angle)});
        c.width=c.height=1;
      }
    }
    copy.setRotation(degrees(normAngle(copy.getRotation().angle+p.rotation)));
  }
  output.setTitle('Documento editado');
  output.setCreator('Bouth PDF Editor');
  return output.save();
}
let currentExportUrl=null;
function clearExportResult(){
  if(currentExportUrl){URL.revokeObjectURL(currentExportUrl);currentExportUrl=null;}
  $('exportResult').classList.add('hidden');
  $('exportDownload').removeAttribute('href');$('exportView').removeAttribute('href');
}
function prepareExportResult(bytes,name){
  clearExportResult();
  currentExportUrl=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
  $('exportDownload').href=currentExportUrl;$('exportDownload').download=name;
  $('exportView').href=currentExportUrl;
  $('exportResult').classList.remove('hidden');
  return currentExportUrl;
}
async function exportPdf({extract=false,print=false}={}){
  if(state.busy||!page())return;
  let preview=null,notice='';
  try{
    finishInline(true);
    const sourceName=page().source.name.replace(/\.pdf$/i,'');
    const list=extract?[page()]:state.pages.slice();
    const prefix=new Set(list.map(p=>p.source.id)).size===1?sourceName:'Documento_combinado';
    const name=prefix+(extract?'_pagina_'+(state.current+1):'_editado')+'.pdf';
    // Abre la pestaña durante el clic de usuario, antes de cualquier await.
    if(print){try{preview=window.open('','_blank');}catch{}}
    busy(true);clearExportResult();status('Preparando PDF…');
    const report={substituted:0};
    const bytes=await makePdf(list,report);
    const url=prepareExportResult(bytes,name);
    const fontNotice=report.substituted?' Se utilizó una fuente similar en '+report.substituted+' carácter(es) no incluidos en las fuentes originales.':'';
    if(print){
      if(preview){try{preview.location.href=url;notice='PDF abierto: usa la opción Imprimir del visor.';}catch{notice='Pulsa Abrir PDF para imprimir.';}}
      else notice='Pulsa Abrir PDF para imprimir; el navegador bloqueó la pestaña automática.';
    }else{
      $('exportDownload').click();
      notice='PDF generado. Si no se descargó automáticamente, pulsa Descargar archivo.';
    }
    notice+=fontNotice;
    toast(notice);
  }catch(err){
    console.error(err);if(preview){try{preview.close();}catch{}}
    notice=err?.userMessage||('No se pudo generar el PDF: '+(err?.message||String(err)));
    toast(notice);
  }finally{
    busy(false);status(notice||modeInfo[state.mode][1]);
  }
}
$('welcomeOpen').onclick=$('openBtn').onclick=()=>chooseFile('open');
$('appendBtn').onclick=()=>chooseFile('append');
$('fileInput').onchange=e=>void addFiles([...e.target.files],state.loadKind);
$('newDoc').onclick=()=>void clearDocument();
$('blankBtn').onclick=()=>void addBlank();
$('rotateBtn').onclick=()=>void rotatePage();
$('deletePage').onclick=()=>void deletePage();
$('moveUp').onclick=()=>void movePage(-1);$('moveDown').onclick=()=>void movePage(1);
$('prevPage').onclick=()=>void goto(state.current-1);$('nextPage').onclick=()=>void goto(state.current+1);
$('zoomIn').onclick=()=>{state.zoom=clamp((state.view?.zoom||1)*1.2,.25,4);void renderPage();};
$('zoomOut').onclick=()=>{state.zoom=clamp((state.view?.zoom||1)/1.2,.25,4);void renderPage();};
$('fitBtn').onclick=()=>{state.zoom='fit';void renderPage();};
$('exportBtn').onclick=()=>void exportPdf();$('printBtn').onclick=()=>void exportPdf({print:true});$('extractBtn').onclick=()=>void exportPdf({extract:true});
for(const b of document.querySelectorAll('[data-mode]'))b.onclick=()=>setMode(b.dataset.mode);
for(const b of document.querySelectorAll('.close-dialog'))b.onclick=()=>b.closest('dialog').close();
$('imageBtn').onclick=()=>{$('imageInput').value='';$('imageInput').click();};
$('imageInput').onchange=e=>void loadImage(e.target.files[0]);
$('signatureBtn').onclick=()=>{clearSignature();$('signatureDialog').showModal();};
const sign=$('signatureCanvas');
sign.addEventListener('pointerdown',e=>{sign.setPointerCapture(e.pointerId);signDrawing=true;const p=signPosition(e);const c=sign.getContext('2d');c.lineWidth=4;c.strokeStyle='#142846';c.lineCap='round';c.lineJoin='round';c.beginPath();c.moveTo(...p);c.lineTo(p[0]+.01,p[1]+.01);c.stroke();signHasInk=true;});
sign.addEventListener('pointermove',e=>{if(signDrawing){const c=sign.getContext('2d');c.lineTo(...signPosition(e));c.stroke();}});
for(const ev of ['pointerup','pointercancel'])sign.addEventListener(ev,()=>{signDrawing=false});
$('clearSign').onclick=clearSignature;$('useSign').onclick=()=>void useSignature();
$('applyEdit').onclick=()=>{
  const op=selected();if(!op)return;
  if(op.kind==='replace'){const problem=multilineProblem({...op,text:$('opText').value},op.id);if(problem){toast(problem);status(problem);return;}}
  const before=captureHistory(),old={...op};
  if(op.kind==='text'||op.kind==='replace'){if(op.kind==='text'&&!$('opText').value.trim()){toast('Introduce un texto.');return;}Object.assign(op,readStyles(),{text:$('opText').value});if(op.kind==='replace'){op.fit=$('inlineFit').checked;op.align=$('inlineAlign').value;}}
  else{op.w=clamp(Number($('opWidth').value)||op.w,1,Math.max(1,state.view.base.width-op.x));op.h=clamp(Number($('opHeight').value)||op.h,1,Math.max(1,state.view.base.height-op.y));}
  if(Object.keys(op).some(k=>!Object.is(op[k],old[k])))recordUndo('Modificar edición',before);
  clearExportResult();updateProperties();drawOverlay();void refreshThumbs();toast('Edición actualizada.');
};
$('removeEdit').onclick=removeSelectedEdit;
$('textColor').oninput=()=>{$('colorLabel').textContent=$('textColor').value;};
function removeSelectedEdit(){
  const op=selected();if(!op||state.busy)return false;
  recordUndo(op.kind==='image'?'Eliminar imagen':'Eliminar edición');clearExportResult();page().ops=page().ops.filter(item=>item.id!==op.id);state.selection=null;
  gesture=null;updateProperties();drawOverlay();void refreshThumbs();
  status(op.kind==='image'?'Imagen eliminada.':modeInfo[state.mode][1]);return true;
}
function handleDeleteImageKey(event){
  if(event.key!=='Delete'&&event.key!=='Del')return;
  if(event.defaultPrevented||event.repeat||event.ctrlKey||event.altKey||event.metaKey||state.busy||inlineEditor||gesture||state.mode!=='select')return;
  const focused=event.target;
  if(focused?.isContentEditable||focused?.closest?.('input,textarea,select,[contenteditable="true"]')||/^(INPUT|TEXTAREA|SELECT)$/i.test(focused?.tagName||'')||document.querySelector?.('dialog[open]'))return;
  if(selected()?.kind!=='image')return;
  event.preventDefault();removeSelectedEdit();
}
window.addEventListener('keydown',handleDeleteImageKey);
window.addEventListener('keydown',handleHistoryKey);
$('undoBtn').onclick=()=>void historyAction(false);$('redoBtn').onclick=()=>void historyAction(true);
const editor=$('editCanvas');editor.addEventListener('pointerdown',onPointerDown);editor.addEventListener('pointermove',onPointerMove);editor.addEventListener('pointerup',onPointerUp);editor.addEventListener('pointercancel',onPointerCancel);
editor.addEventListener('dblclick',e=>{if(state.mode!=='select'||!page()||!state.view)return;const point=localPoint(e),op=point&&hitOp(point);if(op&&(op.kind==='text'||op.kind==='replace')){e.preventDefault();gesture=null;beginInline(point,null,op);}});
const drop=$('welcome');
for(const ev of ['dragover','dragenter'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.add('dragging');});
for(const ev of ['dragleave','drop'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.remove('dragging');});
drop.addEventListener('drop',e=>void addFiles([...e.dataTransfer.files].filter(f=>/\.pdf$/i.test(f.name)||f.type==='application/pdf'),'open'));
let resizeTimer;
window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(page()&&state.zoom==='fit'&&!state.busy)void renderPage();},200);});
window.addEventListener('beforeunload',e=>{if(undoStack.length||state.pages.some(p=>p.ops.length)){e.preventDefault();e.returnValue='';}});
installFontControls();refreshControls();setMode('select');
