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
  replace: ['Corregir texto','Haz clic en una palabra o un valor. Se detectarán la fuente, el tamaño, el estilo y el color del original.'],
  text: ['Texto','Haz clic en el punto de la página donde quieras escribir.'],
  highlight: ['Resaltar','Arrastra sobre el área que deseas resaltar.'],
  whiteout: ['Cubrir','Arrastra para cubrir un área con blanco. Esto no es una censura segura.'],
  image: ['Imagen o firma','Haz clic en la página para colocar la imagen. Puedes ajustar el tamaño después.']
};
let renderTask, toastTimer, gesture, textTarget, signDrawing = false, signHasInk = false;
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
function fontForLine(op,line){
  const profile=op.sourceFont,auto=(op.fontChoice||'auto')==='auto';
  if(auto&&canDisplayExact(profile,line,!!op.bold,!!op.italic)){
    return {font:op.fontSize+'px '+safeFamily(profile.embeddedName),text:Array.from(line,c=>profile.glyphs.get(c)).join(''),exact:true};
  }
  const name=(auto?(profile?.family||op.fontFamily||'Arial'):op.fontChoice)||'Arial';
  const generic=auto?(profile?.generic||'sans-serif'):/serif|cambria|times|georgia|garamond/i.test(name)&&!/sans/i.test(name)?'serif':/mono|courier/i.test(name)?'monospace':'sans-serif';
  const family=['sans-serif','serif','monospace'].includes(name)?name:safeFamily(name)+', '+generic;
  return {font:(op.italic?'italic ':'normal ')+(op.bold?'700 ':'400 ')+op.fontSize+'px '+family,text:line,exact:false};
}
function lineMeasure(op,line){
  const spec=fontForLine(op,line);
  measure.font=spec.font;
  return {...spec,width:Math.max(0,measure.measureText(spec.text).width)};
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
      ctx.save();ctx.font=line.font;
      ctx.translate(op.x+line.offset,op.y+(op.baselineOffset??op.fontSize*.92)+i*op.fontSize*1.22);
      ctx.scale(line.scale,1);
      ctx.fillText(line.text,0,0);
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
  for(const op of page().ops)drawOp(ctx,op);
  if(state.draft){drawOp(ctx,state.draft);const b=bounds(state.draft);ctx.strokeStyle='#286bcb';ctx.lineWidth=1.3/zoom;ctx.setLineDash([4/zoom,3/zoom]);ctx.strokeRect(b.x,b.y,b.w,b.h);}
  const op=selected();
  if(op){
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
    return {color:rgbHex(fg),background:rgbHex(bg)};
  }catch{return defaultColors;}
}
function makeTarget(item,style,profile,t,base,p){
  const fontSize=clamp(Math.hypot(t[2],t[3]),3,300);
  if(Math.abs(t[1])>fontSize*.25||Math.abs(t[2])>fontSize*.25||style?.vertical)return null;
  const advance=Math.max(1,item.width*base.scale*(base.userUnit||1));
  const ascent=clamp(Number(style?.ascent)||.87,.55,1.25),desc=Math.max(.12,Math.min(.45,Math.abs(Number(style?.descent)||.2)));
  const baseline=t[5],origin=t[4],padding=Math.min(.8,Math.max(.25,fontSize*.045));
  const runY=baseline-fontSize*ascent-padding;
  const runH=fontSize*(ascent+desc)+padding*2;
  if(p.x<origin-3||p.x>origin+advance+3||p.y<runY-3||p.y>runY+runH+3)return null;
  const baseStyle={fontChoice:'auto',sourceFont:profile,fontSize,bold:profile.bold,italic:profile.italic};
  const fullMeasured=lineMeasure(baseStyle,item.str).width;
  const sourceScale=clamp(advance/Math.max(1,fullMeasured),.55,1.85);
  const prefixWidth=prefix=>lineMeasure(baseStyle,prefix).width*advance/Math.max(1,fullMeasured);
  function build(text,x,width){
    return {text,x:x-padding,y:runY,w:Math.max(1,width+padding*2),h:runH,fontSize,
      sourceFont:profile,bold:profile.bold,italic:profile.italic,sourceScale,baselineOffset:baseline-runY,insetX:padding,
      align:/^\s*[$€£]?\s*[-(]?[\d.,% )]+\s*$/.test(text)?'right':'left',fit:true};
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
  if(!best)return full;
  best.full=full;
  return best;
}
async function findText(p){
  const view=state.view;
  if(!view)return null;
  const [data,glyphMaps]=await Promise.all([view.pdfPage.getTextContent(),collectGlyphs(view.pdfPage)]);
  if(state.view!==view)return null;
  const items=[];
  for(const item of data.items){
    if(!item.str?.trim()||!item.transform)continue;
    const t=pdfjs.Util.transform(view.base.transform,item.transform);
    const style=data.styles?.[item.fontName]||{};
    const fontSize=Math.hypot(t[2],t[3]);
    const advance=Math.max(1,item.width*view.base.scale*(view.base.userUnit||1));
    if(p.x<t[4]-4||p.x>t[4]+advance+4||p.y<t[5]-fontSize*1.6-4||p.y>t[5]+fontSize*.6+4)continue;
    const profile=sourceFontProfile(view.pdfPage,item,style,glyphMaps);
    const target=makeTarget(item,style,profile,t,view.base,p);
    if(target)items.push(target);
  }
  const target=items.sort((a,b)=>a.w*a.h-b.w*b.h)[0]||null;
  if(target){
    Object.assign(target,detectColors(target,view));
    if(target.full)Object.assign(target.full,detectColors(target.full,view));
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
  $('fontSize').min='3';$('fontSize').max='300';$('fontSize').step='0.1';
  const block=document.createElement('div');
  block.id='textStyleDialog';
  block.innerHTML='<label for="dialogFontChoice">Tipo de letra</label><select id="dialogFontChoice" style="width:100%;border:1px solid #d9e0e8;border-radius:6px;padding:9px;background:#fff;color:#1b2b40">'+optionsHTML()+'</select><p id="dialogFontNote" style="font-size:12px;color:#215ea8;margin:8px 0"></p><div style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><div><label for="dialogFontSize">Tamaño (pt)</label><input id="dialogFontSize" type="number" min="3" max="300" step="0.1" value="12" style="width:100%;padding:8px;border:1px solid #d9e0e8;border-radius:6px"></div><div><label for="dialogTextColor">Color</label><input id="dialogTextColor" type="color" value="#111827" style="width:100%;height:34px;border:1px solid #d9e0e8;border-radius:6px"></div></div><div style="display:flex;gap:18px"><label class="check-label"><input id="dialogBold" type="checkbox"> Negrita</label><label class="check-label"><input id="dialogItalic" type="checkbox"> Cursiva</label></div><div id="replaceOptions" class="hidden" style="border-top:1px solid #d9e0e8;margin-top:8px;padding-top:5px"><label class="check-label" id="fullRunLabel"><input id="fullRun" type="checkbox"> Editar fragmento completo</label><label class="check-label"><input id="fitText" type="checkbox" checked> Ajustar al espacio original</label><label for="alignText">Alineación</label><select id="alignText" style="width:100%;padding:8px;border:1px solid #d9e0e8;border-radius:6px"><option value="left">Izquierda</option><option value="center">Centro</option><option value="right">Derecha</option></select></div>';
  $('replaceWarning').before(block);
  $('replaceWarning').textContent='Se conserva la apariencia mediante una corrección visual. La fuente incrustada solo se usa si dispone de los caracteres nuevos; de lo contrario se usa una fuente similar. No elimina de forma segura el texto anterior.';
  $('textDialog').style.maxHeight='90dvh';
  $('textDialog').style.overflow='auto';
  for(const id of ['dialogFontChoice','dialogFontSize','dialogTextColor','dialogBold','dialogItalic','textValue'])$(id).addEventListener('input',updateDialogFontNote);
  $('fullRun').addEventListener('change',()=>{
    if(!textTarget?.word)return;
    const target=$('fullRun').checked?textTarget.word.full:textTarget.word;
    if(!target)return;
    textTarget.target=target;textTarget.point={x:target.x,y:target.y};
    $('textValue').value=target.text;
    setStyleControls('dialog',{...target,fontChoice:'auto'},target.sourceFont);
    $('alignText').value=target.align;
    updateDialogFontNote();
  });
}
function getStyleIds(area){
  return area==='dialog'?{choice:'dialogFontChoice',size:'dialogFontSize',color:'dialogTextColor',bold:'dialogBold',italic:'dialogItalic',note:'dialogFontNote'}:
    {choice:'fontChoice',size:'fontSize',color:'textColor',bold:'bold',italic:'italic',note:'fontNote'};
}
function setStyleControls(area,op,source){
  const ids=getStyleIds(area);
  $(ids.choice).value=op.fontChoice||'auto';
  if(!$(ids.choice).value)$(ids.choice).value='auto';
  $(ids.size).value=Number((op.fontSize||12).toFixed(2));
  $(ids.color).value=op.color||'#111827';
  $(ids.bold).checked=!!op.bold;$(ids.italic).checked=!!op.italic;
  $(ids.note).textContent=source?'Detectada: '+source.name+(source.embeddedReady?' · fuente incrustada disponible':' · familia equivalente'):'Selecciona una familia o usa la automática.';
  if(area==='side')$('colorLabel').textContent=$(ids.color).value;
}
function readStyles(area='side'){
  const ids=getStyleIds(area);
  return {fontSize:clamp(Number($(ids.size).value)||12,3,300),color:$(ids.color).value,bold:$(ids.bold).checked,italic:$(ids.italic).checked,fontChoice:$(ids.choice).value||'auto'};
}
function updateDialogFontNote(){
  const f=textTarget?.target?.sourceFont,style=readStyles('dialog');
  if(!f){$('dialogFontNote').textContent='La fuente se aplicará al texto nuevo.';return;}
  if(style.fontChoice!=='auto'){$('dialogFontNote').textContent='Fuente elegida: '+style.fontChoice;return;}
  const exact=canDisplayExact(f,$('textValue').value,style.bold,style.italic);
  $('dialogFontNote').textContent='Detectada: '+f.name+' · '+(exact?'glifos de la fuente incrustada':'se utilizará '+f.family+' o su equivalente');
}
function promptText(point,target=null){
  textTarget={pageId:page().id,point,target,word:target};
  $('textDialogTitle').textContent=target?'Corregir texto':'Agregar texto';
  $('textValue').value=target?.text||'';
  $('replaceWarning').classList.toggle('hidden',!target);
  $('replaceOptions').classList.toggle('hidden',!target);
  $('fullRunLabel').classList.toggle('hidden',!target?.full);
  $('fullRun').checked=false;$('fitText').checked=true;$('alignText').value=target?.align||'left';
  setStyleControls('dialog',target?{...target,fontChoice:'auto'}:readStyles(),target?.sourceFont);
  updateDialogFontNote();
  $('textDialog').showModal();$('textValue').focus();$('textValue').select();
}
async function onPointerDown(e){
  if(state.busy||!page()||!state.view||e.button!==0)return;
  let p=localPoint(e);if(!p)return;e.preventDefault();
  const mode=state.mode;
  if(mode==='text'){promptText(p);return;}
  if(mode==='replace'){
    try{
      const id=page().id,target=await findText(p);
      if(page()?.id!==id||state.mode!=='replace')return;
      if(!target){toast('No se encontró texto seleccionable. Usa Cubrir y Texto para corregir un PDF escaneado.');return;}
      promptText({x:target.x,y:target.y},target);
    }catch(e){toast('No se pudo identificar texto en esta página.');}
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
      const scale=Math.max(.6,Math.min(3,3600/Math.max(base.width,base.height)));
      const c=document.createElement('canvas');c.width=Math.ceil(base.width*scale);c.height=Math.ceil(base.height*scale);
      const ctx=c.getContext('2d');ctx.scale(scale,scale);
      for(const op of p.ops)drawOp(ctx,op);
      const png=await new Promise((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error('No se pudo crear capa de edición')),'image/png'));
      const image=await output.embedPng(await png.arrayBuffer());
      const bl=base.convertToPdfPoint(0,c.height/scale),br=base.convertToPdfPoint(c.width/scale,c.height/scale);
      const tl=base.convertToPdfPoint(0,0);
      const angle=Math.atan2(br[1]-bl[1],br[0]-bl[0])*180/Math.PI;
      copy.drawImage(image,{x:bl[0],y:bl[1],width:Math.hypot(br[0]-bl[0],br[1]-bl[1]),height:Math.hypot(tl[0]-bl[0],tl[1]-bl[1]),rotate:degrees(angle)});
      c.width=c.height=1;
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
$('textForm').onsubmit=e=>{
  e.preventDefault();
  if(!textTarget||page()?.id!==textTarget.pageId)return;
  const text=$('textValue').value;if(!text.trim())return;
  const target=textTarget.target;
  const op={kind:target?'replace':'text',...textTarget.point,...readStyles('dialog'),text};
  if(target){
    Object.assign(op,{coverW:target.w,coverH:target.h,sourceFont:target.sourceFont,sourceScale:target.sourceScale,
      baselineOffset:target.baselineOffset,insetX:target.insetX,background:target.background,fit:$('fitText').checked,align:$('alignText').value});
  }
  $('textDialog').close();addOp(op);textTarget=null;
};
$('applyEdit').onclick=()=>{
  const op=selected();if(!op)return;
  if(op.kind==='text'||op.kind==='replace'){if(!$('opText').value.trim()){toast('Introduce un texto.');return;}Object.assign(op,readStyles(),{text:$('opText').value});}
  else{op.w=clamp(Number($('opWidth').value)||op.w,1,Math.max(1,state.view.base.width-op.x));op.h=clamp(Number($('opHeight').value)||op.h,1,Math.max(1,state.view.base.height-op.y));}
  updateProperties();drawOverlay();void refreshThumbs();toast('Edición actualizada.');
};
$('removeEdit').onclick=()=>{
  if(!selected())return;page().ops=page().ops.filter(op=>op.id!==state.selection);state.selection=null;updateProperties();drawOverlay();void refreshThumbs();
};
$('textColor').oninput=()=>{$('colorLabel').textContent=$('textColor').value;};
const editor=$('editCanvas');editor.addEventListener('pointerdown',onPointerDown);editor.addEventListener('pointermove',onPointerMove);editor.addEventListener('pointerup',onPointerUp);editor.addEventListener('pointercancel',onPointerCancel);
const drop=$('welcome');
for(const ev of ['dragover','dragenter'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.add('dragging');});
for(const ev of ['dragleave','drop'])drop.addEventListener(ev,e=>{e.preventDefault();drop.querySelector('.welcome-card').classList.remove('dragging');});
drop.addEventListener('drop',e=>void addFiles([...e.dataTransfer.files].filter(f=>/\.pdf$/i.test(f.name)||f.type==='application/pdf'),'open'));
let resizeTimer;
window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(page()&&state.zoom==='fit'&&!state.busy)void renderPage();},200);});
window.addEventListener('beforeunload',e=>{if(state.pages.some(p=>p.ops.length)){e.preventDefault();e.returnValue='';}});
installFontControls();refreshControls();setMode('select');
