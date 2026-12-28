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
  select: ['Selección','Selecciona una edición sobre la página para modificarla, moverla o eliminarla.'],
  replace: ['Corregir texto','Haz clic en un renglón para editarlo completo. Mayús + clic selecciona solo una palabra. Enter confirma; Esc cancela.'],
  text: ['Texto','Haz clic en el punto de la página y escribe directamente. Enter confirma; Esc cancela.'],
  highlight: ['Resaltar','Arrastra sobre el área que deseas resaltar.'],
  whiteout: ['Cubrir','Arrastra para cubrir un área con blanco. Esto no es una censura segura.'],
  image: ['Imagen o firma','Haz clic en la página para colocar la imagen. Puedes ajustar el tamaño después.']
};
let renderTask, toastTimer, gesture, inlineEditor=null, inlineRequest=0, signDrawing = false, signHasInk = false;
const page = () => state.pages[state.current];
const selected = () => page()?.ops.find(op => op.id === state.selection);
const uid = () => crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
const clamp = (n,a,b) => Math.min(b, Math.max(a,n));
const normAngle = n => ((n % 360) + 360) % 360;

function toast(message) {
  $('toast').textContent=message;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer=setTimeout(()=> $('toast').classList.add('hidden'),4600);
}
function status(message) {$('status').textContent=message;}
function busy(value) {
  state.busy=value;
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
  updateProperties();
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
    if(kind==='open'){
      await releaseSources();
      state.pages=additions;state.current=0;state.zoom='fit';
    }else{
      const start=state.pages.length;
      state.pages.push(...additions);state.current=start;
    }
    state.selection=null;state.view=null;setMode('select');refreshControls();
    await refreshThumbs();await renderPage();
    if(failures.length)toast('No se abrieron: '+failures.join(', '));
    else toast(additions.length+' página(s) cargada(s).');
  }finally{busy(false);refreshControls();}
}
async function releaseSources(){
  finishInline(false);inlineRequest++;
  if(renderTask){try{renderTask.cancel()}catch{}}
  state.renderNumber++;
  state.view=null;
  const sources=new Set(state.pages.map(p=>p.source));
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
    state.pages.splice(state.current+1,0,...sourcePages(source));state.current++;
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
        setMap(ctx,base,view);for(const op of p.ops)drawOp(ctx,op);ctx.resetTransform();
      }catch(e){console.warn('Miniatura no disponible',e);}
    }
  }
  void run();
}
async function goto(index){
  if(state.busy||index<0||index>=state.pages.length)return;
  state.current=index;state.selection=null;state.draft=null;
  refreshControls();
  for(const b of $('pageList').children)b.classList.toggle('selected',b.dataset.pageId===page().id);
  await renderPage();
}
async function movePage(step){
  const target=state.current+step;
  if(target<0||target>=state.pages.length||state.busy)return;
  [state.pages[state.current],state.pages[target]]=[state.pages[target],state.pages[state.current]];
  state.current=target;refreshControls();await refreshThumbs();await renderPage();
}
async function rotatePage(){
  if(!page()||state.busy)return;
  page().rotation=normAngle(page().rotation+90);
  await refreshThumbs();await renderPage();
}
async function deletePage(){
  if(!page()||state.busy)return;
  if(!confirm('¿Eliminar esta página del documento?'))return;
  if(state.pages.length===1){await releaseSources();state.pages=[];state.current=0;state.selection=null;refreshControls();return;}
  const removed=state.pages.splice(state.current,1)[0];
  if(!state.pages.some(p=>p.source===removed.source))await removed.source.doc.destroy().catch(()=>{});
  state.current=Math.min(state.current,state.pages.length-1);
  state.selection=null;refreshControls();await refreshThumbs();await renderPage();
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
function textLayout(op){
  const lines=op.text.split('\n');
  return lines.map(line=>{
    const measured=lineMeasure(op,line),sourceScale=op.kind==='replace'?(op.sourceScale||1):1;
    let scale=sourceScale;
    const available=Math.max(1,(op.coverW||0)-(op.insetX||0)*2);
    if(op.kind==='replace'&&op.fit!==false&&measured.width*scale>available)scale=available/Math.max(1,measured.width);
    const width=measured.width*scale;
    const slack=op.kind==='replace'?Math.max(0,available-width):0;
    const align=op.align==='right'?slack:op.align==='center'?slack/2:0;
    return {...measured,scale,width,offset:(op.insetX??0.5)+align};
  });
}
function textSize(op){
  const lines=textLayout(op);
  return {w:Math.max(8,...lines.map(l=>l.width+l.offset))+2,h:Math.max(8,(op.baselineOffset??op.fontSize*.92)+(lines.length-1)*op.fontSize*1.22+op.fontSize*.27)};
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
      ctx.translate(op.x+line.offset,op.y+(op.baselineOffset??op.fontSize*.92)+i*op.fontSize*1.22);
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
function drawOverlay(){
  if(!state.view||state.view.id!==page()?.id)return;
  const {base,view,ratio,zoom}=state.view;
  const canvas=$('editCanvas'),ctx=canvas.getContext('2d');
  ctx.resetTransform();ctx.clearRect(0,0,canvas.width,canvas.height);
  setMap(ctx,base,view,ratio);
  const activeInline=inlineEditor?.pageId===page().id?inlineEditor:null;
  const changed=activeInline&&activeInline.input.value!==activeInline.original;
  for(const op of page().ops)if(!changed||op.id!==activeInline.existingId)drawOp(ctx,op);
  if(changed){
    const draft={...activeInline.op,text:activeInline.input.value};
    if(draft.kind==='replace'||draft.text.trim())drawOp(ctx,draft);
  }
  if(state.draft){drawOp(ctx,state.draft);const b=bounds(state.draft);ctx.strokeStyle='#286bcb';ctx.lineWidth=1.3/zoom;ctx.setLineDash([4/zoom,3/zoom]);ctx.strokeRect(b.x,b.y,b.w,b.h);}
  const op=selected();
  if(op&&!activeInline){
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
  op.id=uid();page().ops.push(op);setMode('select');state.selection=op.id;updateProperties();drawOverlay();void refreshThumbs();
}
function localPoint(event){
  if(!state.view)return null;
  const r=$('editCanvas').getBoundingClientRect();
  const x=(event.clientX-r.left)*state.view.view.width/r.width;
  const y=(event.clientY-r.top)*state.view.view.height/r.height;
  const [bx,by]=mapPoint(state.view.view,state.view.base,x,y);
  return {x:clamp(bx,0,state.view.base.width),y:clamp(by,0,state.view.base.height)};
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
    if(d<dist){dist=d;best=build(match[0],origin+l,Math.max(1,r-l));}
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
  const runs=collectLineRuns(data,view.base,p),anchor=hitRun(runs,p);
  if(!anchor)return null;
  const group=stitchLine(anchor,runs),first=group[0];
  const item=syntheticLine(group,view.base);
  const profile=sourceFontProfile(view.pdfPage,anchor.item,anchor.style,glyphMaps);
  const target=makeTarget(item,first.style,profile,first.t,view.base,p);
  if(target){
    Object.assign(target,detectColors(target,view));
    if(target.word)Object.assign(target.word,detectColors(target.word,view));
  }
  return target;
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
  $('fontNote').textContent=source?'Detectada: '+source.name+(source.embeddedReady?' · fuente incrustada disponible':' · familia equivalente'):'Selecciona una familia o usa la automática.';
  $('colorLabel').textContent=$('textColor').value;
  $('inlineStyleOptions').classList.toggle('hidden',op.kind!=='replace');
  $('inlineFit').checked=op.fit!==false;$('inlineAlign').value=op.align||'left';
}
function readStyles(){
  return {fontSize:clamp(Number($('fontSize').value)||12,1,300),color:$('textColor').value,bold:$('bold').checked,italic:$('italic').checked,fontChoice:$('fontChoice').value||'auto'};
}
// Un único campo editable situado sobre la coordenada exacta de la página.
// Se confirma con Enter o al salir del campo; Escape descarta sin crear otra edición.
function makeInlineOperation(point,target){
  if(!target)return {kind:'text',...point,...readStyles(),text:''};
  return {kind:'replace',x:target.x,y:target.y,text:target.text,
    fontSize:target.fontSize,color:target.color,bold:target.bold,italic:target.italic,fontChoice:'auto',
    coverW:target.w,coverH:target.h,sourceFont:target.sourceFont,sourceScale:target.sourceScale,
    baselineOffset:target.baselineOffset,insetX:target.insetX,background:target.background,fit:target.fit!==false,align:target.align};
}
function positionInline(){
  const edit=inlineEditor,view=state.view;
  if(!edit||!view||view.id!==edit.pageId)return;
  const {input,op}=edit;
  const a=mapPoint(view.base,view.view,op.x,op.y),b=mapPoint(view.base,view.view,op.x+1,op.y),c=mapPoint(view.base,view.view,op.x,op.y+1);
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
  input.style.lineHeight=(op.fontSize*1.22)+'px';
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
  input.style.height=Math.max(op.coverH||0,op.fontSize*1.22*lines.length+0.5)+'px';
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
      if(!value&&existing.kind==='text'){destination.ops=destination.ops.filter(o=>o.id!==existingId);state.selection=null;}
      else{existing.text=value;state.selection=existingId;}
      changed=true;
    }else if(existing)state.selection=existingId;
  }else if((op.kind==='replace'&&value!==original)||(op.kind==='text'&&value.trim())){
    const final={...op,text:value,id:uid()};
    destination.ops.push(final);
    if(page()?.id===pageId)state.selection=final.id;
    changed=true;
  }
  if(page()?.id===pageId){updateProperties();drawOverlay();status(modeInfo[state.mode][1]);}
  if(changed)void refreshThumbs();
}
function beginInline(point,target=null,existing=null){
  finishInline(true);
  if(!state.view||state.view.id!==page()?.id)return;
  const op=existing?{...existing}:makeInlineOperation(point,target);
  const input=document.createElement('textarea');
  input.rows=1;
  input.id='inlinePdfText';
  input.setAttribute('aria-label','Editar texto directamente en el PDF');
  input.setAttribute('autocomplete','off');input.spellcheck=false;input.wrap='off';
  input.value=op.text||'';
  Object.assign(input.style,{position:'absolute',left:'0',top:'0',zIndex:'5',boxSizing:'border-box',border:'none',
    outline:'1.5px solid #2469c6',borderRadius:'1px',boxShadow:'0 0 0 1px #d6e8ff',resize:'none',overflow:'hidden',
    margin:'0',transformOrigin:'0 0',whiteSpace:'pre',letterSpacing:'normal',appearance:'none',display:'block'});
  inlineEditor={input,op,pageId:page().id,existingId:existing?.id||null,original:input.value};
  $('paper').append(input);
  state.selection=existing?.id||null;
  updateProperties();setStyleControls('side',op,op.sourceFont);drawOverlay();
  positionInline();
  input.addEventListener('input',()=>{
    if(inlineEditor?.input!==input)return;
    positionInline();drawOverlay();
    const f=op.sourceFont;
    if(f)$('fontNote').textContent='Detectada: '+f.name+' · '+(canDisplayExact(f,input.value,!!op.bold,!!op.italic)?'fuente incrustada original':'glifos originales disponibles + '+f.family+' cuando sea necesario');
  });
  input.addEventListener('keydown',e=>{
    if(e.isComposing)return;
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();finishInline(false);}
    else if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();e.stopPropagation();finishInline(true);}
  });
  input.addEventListener('blur',()=>{if(inlineEditor?.input===input)finishInline(true);});
  input.addEventListener('pointerdown',e=>e.stopPropagation());
  status('Editando directamente sobre el PDF · Enter: confirmar · Esc: cancelar · Mayús + Enter: nueva línea');
  input.focus({preventScroll:true});input.select();
}
async function onPointerDown(e){
  if(state.busy||!page()||!state.view||e.button!==0)return;
  const p=localPoint(e);if(!p)return;e.preventDefault();
  finishInline(true); const request=++inlineRequest,mode=state.mode;
  if(mode==='text'){beginInline(p);return;}
  if(mode==='replace'){
    const prior=hitOp(p);
    if(prior&&(prior.kind==='text'||prior.kind==='replace')){beginInline(p,null,prior);return;}
    try{
      const id=page().id,view=state.view,word=await findText(p);
      if(request!==inlineRequest||page()?.id!==id||state.mode!=='replace'||state.view!==view)return;
      if(!word){toast('No se encontró texto seleccionable. Usa Cubrir y Texto para corregir un PDF escaneado.');return;}
      const target=e.shiftKey&&word.word?word.word:word;
      beginInline({x:target.x,y:target.y},target);
    }catch(err){console.error(err);toast('No se pudo identificar texto en esta página.');}
    return;
  }
  if(mode==='image'&&state.pendingImage){
    const image=state.pendingImage,ratio=image.naturalHeight/image.naturalWidth;
    let w=Math.min(mode==='image'?150:140,state.view.base.width-p.x);
    let h=w*ratio;if(h>state.view.base.height-p.y){h=state.view.base.height-p.y;w=h/ratio;}
    if(w<2||h<2){toast('Coloca la imagen un poco más hacia el centro.');return;}
    addOp({kind:'image',x:p.x,y:p.y,w,h,image});state.pendingImage=null;return;
  }
  if(mode==='select'){
    const op=hitOp(p);selectOp(op);
    if(!op)return;
    gesture={mode,op,start:p,origin:{x:op.x,y:op.y},moved:false,pointer:e.pointerId};
  }else{
    state.draft={kind:mode,x:p.x,y:p.y,w:0,h:0};
    gesture={mode,start:p,pointer:e.pointerId};
  }
  $('editCanvas').setPointerCapture(e.pointerId);drawOverlay();
}
function onPointerMove(e){
  if(!gesture||gesture.pointer!==e.pointerId)return;
  const p=localPoint(e);if(!p)return;
  if(gesture.mode==='select'){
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
  if(g.mode==='select'){if(g.moved)void refreshThumbs();return;}
  const draft=state.draft;state.draft=null;
  if(draft&&draft.w>2&&draft.h>2)addOp(draft);else drawOverlay();
}
function onPointerCancel(){gesture=null;state.draft=null;drawOverlay();}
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
async function makePdf(pages){
  const output=await PDFDocument.create();
  for(const p of pages){
    const [copy]=await output.copyPages(p.source.libDoc,[p.index]);output.addPage(copy);
    if(p.ops.length){
      const {base}=await getView(p);
      // Las correcciones tipográficas ocupan pocos puntos. Renderizar cada
      // región a alta resolución evita que el texto pequeño quede pixelado.
      for(const op of p.ops){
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
  output.setCreator('PDF Editor Pro');
  return output.save();
}
function downloadBytes(bytes,name){
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
  const a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
async function exportPdf({extract=false,print=false}={}){
  finishInline(true);
  if(state.busy||!page())return;
  const sourceName=page().source.name.replace(/\.pdf$/i,'');
  const list=extract?[page()]:state.pages.slice();
  const prefix=new Set(list.map(p=>p.source.id)).size===1?sourceName:'Documento_combinado';
  const name=prefix+(extract?'_pagina_'+(state.current+1):'_editado')+'.pdf';
  const preview=print?window.open('','_blank'):null;
  busy(true);status('Preparando PDF…');
  try{
    const bytes=await makePdf(list);
    if(print){
      const url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
      if(preview){preview.location.href=url;toast('Usa la opción Imprimir del visor que se abrió.');}
      else {downloadBytes(bytes,name);toast('Se bloqueó la vista previa. Abre el PDF descargado para imprimir.');}
      setTimeout(()=>URL.revokeObjectURL(url),10*60*1000);
    }else{downloadBytes(bytes,name);toast('PDF preparado para descargar.');}
  }catch(err){console.error(err);if(preview)preview.close();toast('No se pudo generar el PDF. Comprueba que el original no esté protegido.');}
  finally{busy(false);status(modeInfo[state.mode][1]);}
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
  if(op.kind==='text'||op.kind==='replace'){if(op.kind==='text'&&!$('opText').value.trim()){toast('Introduce un texto.');return;}Object.assign(op,readStyles(),{text:$('opText').value});if(op.kind==='replace'){op.fit=$('inlineFit').checked;op.align=$('inlineAlign').value;}}
  else{op.w=clamp(Number($('opWidth').value)||op.w,1,Math.max(1,state.view.base.width-op.x));op.h=clamp(Number($('opHeight').value)||op.h,1,Math.max(1,state.view.base.height-op.y));}
  updateProperties();drawOverlay();void refreshThumbs();toast('Edición actualizada.');
};
$('removeEdit').onclick=()=>{
  if(!selected())return;page().ops=page().ops.filter(op=>op.id!==state.selection);state.selection=null;updateProperties();drawOverlay();void refreshThumbs();
};
$('textColor').oninput=()=>{$('colorLabel').textContent=$('textColor').value;};
const editor=$('editCanvas');editor.addEventListener('pointerdown',onPointerDown);editor.addEventListener('pointermove',onPointerMove);editor.addEventListener('pointerup',onPointerUp);editor.addEventListener('pointercancel',onPointerCancel);
editor.addEventListener('dblclick',e=>{if(state.mode!=='select'||!page()||!state.view)return;const point=localPoint(e),op=point&&hitOp(point);if(op&&(op.kind==='text'||op.kind==='replace')){e.preventDefault();gesture=null;beginInline(point,null,op);}});
const drop=$('welcome');
for(const ev of ['dragover','dragenter'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.add('dragging');});
for(const ev of ['dragleave','drop'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.remove('dragging');});
drop.addEventListener('drop',e=>void addFiles([...e.dataTransfer.files].filter(f=>/\.pdf$/i.test(f.name)||f.type==='application/pdf'),'open'));
let resizeTimer;
window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(page()&&state.zoom==='fit'&&!state.busy)void renderPage();},200);});
window.addEventListener('beforeunload',e=>{if(state.pages.some(p=>p.ops.length)){e.preventDefault();e.returnValue='';}});
installFontControls();refreshControls();setMode('select');
