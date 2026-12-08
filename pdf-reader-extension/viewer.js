const { pdfjsLib } = globalThis;
// Worker: local in extension, CDN fallback when opened as a plain file
const inExt = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL);
pdfjsLib.GlobalWorkerOptions.workerSrc = inExt
  ? chrome.runtime.getURL("lib/pdf.worker.min.js")
  : "lib/pdf.worker.min.js";

// ---- State ----
let pdfDoc = null, scale = 1.0, baseFitScale = null;
const pageEls = {};
let textCache = {}, currentPage = 1;
let originalBytes = null, docName = "document.pdf";
// Everything the user placed on the pages (signatures and text boxes).
// Positions and sizes are in page units at scale 1 (PDF points, origin top-left),
// so they survive zooming and resizing.
let annots = [];

const el = id => document.getElementById(id);
const viewer = el("viewer"), pagesEl = el("pages"), emptyEl = el("empty"), loadbar = el("loadbar");

// ================= THEME TOGGLE =================
const THEMES = [
  { id:"sprout",    name:"Sprout" },
  { id:"parchment", name:"Parchment" },
];
function applyTheme(id){
  const t = THEMES.find(x=>x.id===id) || THEMES[0];
  document.documentElement.setAttribute("data-theme", t.id);
  el("themeName").textContent = t.name;
  try{ localStorage.setItem("pdfreader-theme", t.id); }catch(_){}
}
el("themeBtn").onclick = ()=>{
  const cur = document.documentElement.getAttribute("data-theme") || "sprout";
  const idx = THEMES.findIndex(x=>x.id===cur);
  applyTheme(THEMES[(idx+1)%THEMES.length].id);
};
applyTheme((()=>{ try{ return localStorage.getItem("pdfreader-theme"); }catch(_){ return "sprout"; } })() || "sprout");

// ================= FILE OPENING =================
el("openBtn").onclick = ()=> el("fileInput").click();
el("fileInput").onchange = e => { if (e.target.files[0]) loadFile(e.target.files[0]); };

["dragenter","dragover"].forEach(ev => viewer.addEventListener(ev, e => { e.preventDefault(); emptyEl.classList.add("drag"); }));
["dragleave","drop"].forEach(ev => viewer.addEventListener(ev, e => { e.preventDefault(); if (ev!=="drop") emptyEl.classList.remove("drag"); }));
viewer.addEventListener("drop", e => {
  emptyEl.classList.remove("drag");
  const f = e.dataTransfer.files[0];
  if (f && f.type === "application/pdf") loadFile(f);
});

function progress(p){ loadbar.style.width = (p*100)+"%"; if(p>=1) setTimeout(()=>loadbar.style.width="0",400); }

async function loadArrayBuffer(buf, name){
  originalBytes = buf.slice(0);
  annots = [];
  setTextMode(false);
  const task = pdfjsLib.getDocument({ data: buf });
  task.onProgress = ({loaded,total}) => { if(total) progress(0.3 + 0.5*(loaded/total)); };
  pdfDoc = await task.promise;
  textCache = {};
  clearFind();
  docName = name || "document.pdf";
  el("docTitle").textContent = docName;
  el("pageCount").textContent = pdfDoc.numPages;
  el("saveBtn").style.display = "inline-flex";
  emptyEl.style.display = "none";
  pagesEl.style.display = "flex";
  baseFitScale = null;
  await buildPages();
  buildThumbnails();
  buildOutline();
  el("searchResults").innerHTML = '<div class="hint">Type and press Enter to search all pages.</div>';
  progress(1);
}
async function loadFile(file){ progress(0.1); const buf = await file.arrayBuffer(); progress(0.3); await loadArrayBuffer(buf, file.name); }

// Auto-open a ?file= URL (extension redirect target)
async function autoOpenFromQuery(){
  const marker = "?file=";
  const i = location.href.indexOf(marker);
  if (i === -1) return;
  let target = location.href.substring(i + marker.length);
  try { target = decodeURIComponent(target); } catch(_){}
  if (!target) return;
  try{
    progress(0.15);
    const resp = await fetch(target);
    progress(0.3);
    const buf = await resp.arrayBuffer();
    const name = target.split("/").pop().split("?")[0] || "document.pdf";
    await loadArrayBuffer(buf, name);
  }catch(err){
    emptyEl.querySelector("h2").textContent = "Couldn't load that PDF";
    emptyEl.querySelector(".lock").textContent = "🔒 " + (err.message || "Network error");
  }
}
autoOpenFromQuery();

// ================= RENDERING =================
async function computeFit(){
  const page = await pdfDoc.getPage(1);
  const vp = page.getViewport({ scale: 1 });
  const avail = viewer.clientWidth - 64;
  baseFitScale = Math.max(0.2, avail / vp.width);
}
function effScale(){ return (baseFitScale || 1) * scale; }
function zlabel(){ el("zoomLabel").textContent = Math.round(scale*100)+"%"; }

async function buildPages(){
  pagesEl.innerHTML = "";
  for (const k in pageEls) delete pageEls[k];
  if (baseFitScale === null) await computeFit();
  for (let n = 1; n <= pdfDoc.numPages; n++){
    const page = await pdfDoc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const wrap = document.createElement("div");
    wrap.className = "page-wrap";
    wrap.style.width = (vp1.width*effScale()) + "px"; wrap.style.height = (vp1.height*effScale()) + "px";
    wrap.style.setProperty("--scale-factor", effScale());
    wrap.dataset.page = n;
    pagesEl.appendChild(wrap);
    pageEls[n] = { wrap, rendered:false, renderScale:null, renderPromise:null, textDivs:[], w1:vp1.width, h1:vp1.height };
  }
  observePages(); zlabel();
}

let io;
function observePages(){
  if (io) io.disconnect();
  io = new IntersectionObserver(entries => {
    entries.forEach(en => {
      const n = +en.target.dataset.page;
      if (en.isIntersecting){ renderPage(n); currentPage = n; el("pageInput").value = n; markThumb(n); }
    });
  }, { root: viewer, rootMargin: "300px 0px" });
  Object.values(pageEls).forEach(p => io.observe(p.wrap));
}

// Render a page once per scale. Concurrent callers share the same promise.
function renderPage(n){
  const slot = pageEls[n];
  if (!slot) return Promise.resolve();
  const s = effScale();
  if (slot.renderScale === s && (slot.rendered || slot.renderPromise)) return slot.renderPromise || Promise.resolve();
  slot.renderScale = s; slot.rendered = false;
  const p = (async ()=>{
    const page = await pdfDoc.getPage(n);
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: s });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * dpr); canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = vp.width + "px"; canvas.style.height = vp.height + "px";
    const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const textContent = await page.getTextContent();
    if (slot.renderScale !== s) return;            // zoom changed meanwhile; a newer render wins
    // keep placed annotations, only swap rendered canvas/text
    slot.wrap.querySelectorAll("canvas,.textLayer").forEach(e=>e.remove());
    slot.wrap.insertBefore(canvas, slot.wrap.firstChild);
    const tl = document.createElement("div");
    tl.className = "textLayer";
    tl.style.setProperty("--scale-factor", s);
    slot.wrap.insertBefore(tl, canvas.nextSibling);
    const textDivs = [];
    await pdfjsLib.renderTextLayer({ textContentSource: textContent, container: tl, viewport: vp, textDivs }).promise;
    if (slot.renderScale !== s) return;
    slot.textDivs = textDivs;
    slot.rendered = true;
    highlightPage(n);
  })();
  slot.renderPromise = p;
  p.finally(()=>{ if (slot.renderPromise === p) slot.renderPromise = null; });
  return p;
}

// ================= ZOOM =================
function setScale(s){ scale = Math.min(4, Math.max(0.25, s)); resizeWraps(); }
async function resizeWraps(){
  const s = effScale();
  for (const n in pageEls){
    const p = pageEls[n];
    p.wrap.style.width = (p.w1*s)+"px"; p.wrap.style.height = (p.h1*s)+"px";
    p.wrap.style.setProperty("--scale-factor", s);
  }
  annots.forEach(layoutAnnot);
  zlabel();
  Object.keys(pageEls).forEach(n=>{
    const r = pageEls[n].wrap.getBoundingClientRect();
    if (r.bottom>0 && r.top<window.innerHeight+400) renderPage(+n);
  });
}
el("zoomIn").onclick = ()=>{ setScale(scale+0.15); };
el("zoomOut").onclick = ()=>{ setScale(scale-0.15); };
el("fitWidth").onclick = async ()=>{ await computeFit(); scale=1; await resizeWraps(); };
viewer.addEventListener("wheel", e=>{ if (e.ctrlKey || e.metaKey){ e.preventDefault(); setScale(scale + (e.deltaY<0?0.1:-0.1)); } }, { passive:false });

el("pageInput").addEventListener("change", e=>{ const n = parseInt(e.target.value,10); if (n>=1 && n<=pdfDoc.numPages) gotoPage(n); });
function gotoPage(n){ const slot = pageEls[n]; if (slot) slot.wrap.scrollIntoView({ behavior:"smooth", block:"start" }); }

// ================= SIDEBAR =================
el("toggleSidebar").onclick = ()=> el("sidebar").classList.toggle("collapsed");
document.querySelectorAll(".tab").forEach(t=>{
  t.onclick = ()=>{
    document.querySelectorAll(".tab").forEach(x=>x.classList.remove("active"));
    document.querySelectorAll(".pane").forEach(x=>x.classList.remove("active"));
    t.classList.add("active"); el("pane-"+t.dataset.pane).classList.add("active");
  };
});

async function buildThumbnails(){
  const pane = el("pane-thumbs"); pane.innerHTML = "";
  for (let n=1;n<=pdfDoc.numPages;n++){
    const div = document.createElement("div");
    div.className = "thumb"; div.dataset.page = n;
    div.innerHTML = `<canvas></canvas><div class="lbl">${n}</div>`;
    div.onclick = ()=> gotoPage(n);
    pane.appendChild(div);
  }
  const tio = new IntersectionObserver(async (entries)=>{
    for (const en of entries){
      if (!en.isIntersecting) continue;
      tio.unobserve(en.target);
      const n = +en.target.dataset.page;
      const page = await pdfDoc.getPage(n);
      const vp = page.getViewport({ scale: 0.3 });
      const c = en.target.querySelector("canvas");
      c.width = vp.width; c.height = vp.height;
      await page.render({ canvasContext:c.getContext("2d"), viewport:vp }).promise;
    }
  }, { root: pane, rootMargin:"200px" });
  pane.querySelectorAll(".thumb").forEach(t=>tio.observe(t));
}
function markThumb(n){
  document.querySelectorAll(".thumb").forEach(t=>t.classList.toggle("active", +t.dataset.page===n));
  const active = document.querySelector(".thumb.active"); if (active) active.scrollIntoView({ block:"nearest" });
}

async function buildOutline(){
  const pane = el("pane-outline");
  const outline = await pdfDoc.getOutline();
  if (!outline || !outline.length){ pane.innerHTML = '<div class="hint">No outline available.</div>'; return; }
  pane.innerHTML = "";
  const render = (items, depth)=>{
    items.forEach(it=>{
      const d = document.createElement("div");
      d.className = "outline-item"; d.style.paddingLeft = (8 + depth*14) + "px"; d.textContent = it.title;
      d.onclick = async ()=>{
        try{ let dest = it.dest; if (typeof dest === "string") dest = await pdfDoc.getDestination(dest);
          const idx = await pdfDoc.getPageIndex(dest[0]); gotoPage(idx+1); }catch(_){}
      };
      pane.appendChild(d);
      if (it.items && it.items.length) render(it.items, depth+1);
    });
  };
  render(outline, 0);
}

// ================= SEARCH =================
// Page text model: all text items joined with spaces, plus each item's range,
// so a match can be mapped back to the text-layer spans that hold it.
// Item order matches the textDivs pdf.js creates (one span per item with a `str`).
async function getPageModel(n){
  if (textCache[n]) return textCache[n];
  const page = await pdfDoc.getPage(n);
  const tc = await page.getTextContent();
  let text = ""; const items = [];
  for (const it of tc.items){
    if (it.str === undefined) continue;
    if (items.length) text += " ";
    items.push({ start:text.length, end:text.length + it.str.length });
    text += it.str;
  }
  return (textCache[n] = { text, lower:text.toLowerCase(), items });
}

// Find state shared by the toolbar find bar and the sidebar Search tab
let find = { q:"", matches:[], idx:-1 };

async function computeMatches(q){
  const ql = q.toLowerCase(), matches = [];
  for (let n=1;n<=pdfDoc.numPages;n++){
    const m = await getPageModel(n);
    let i = m.lower.indexOf(ql);
    while (i !== -1){ matches.push({ page:n, start:i, end:i+ql.length }); i = m.lower.indexOf(ql, i+ql.length); }
  }
  return matches;
}

let findRun = 0;
async function runFind(q, opts={}){
  q = (q||"").trim();
  if (!pdfDoc || !q){ clearFind(); return; }
  const run = ++findRun;
  const matches = q === find.q ? find.matches : await computeMatches(q);
  if (run !== findRun) return;                       // a newer search started
  find = { q, matches, idx:-1 };
  if (!matches.length){ updateFindCount(); refreshHighlights(); return; }
  const fromPage = opts.page || currentPage;
  let idx = matches.findIndex(m => m.page >= fromPage);
  if (idx === -1) idx = 0;
  await gotoMatch(idx);
}
function clearFind(){
  findRun++;
  find = { q:"", matches:[], idx:-1 };
  updateFindCount(); refreshHighlights();
}
function updateFindCount(){
  const c = el("findCount");
  if (!find.q){ c.textContent = ""; c.classList.remove("none"); return; }
  c.textContent = find.matches.length ? `${find.idx+1} of ${find.matches.length}` : "No matches";
  c.classList.toggle("none", !find.matches.length);
}
async function gotoMatch(idx){
  if (!find.matches.length) return;
  find.idx = (idx + find.matches.length) % find.matches.length;
  updateFindCount();
  const m = find.matches[find.idx];
  const slot = pageEls[m.page];
  refreshHighlights();
  slot.wrap.scrollIntoView({ block:"start" });          // makes the page render
  await renderPage(m.page);
  highlightPage(m.page);
  const cur = slot.wrap.querySelector(".textLayer mark.cur");
  if (cur) cur.scrollIntoView({ block:"center", inline:"nearest" });
}
function refreshHighlights(){ for (const n in pageEls) if (pageEls[n].rendered) highlightPage(+n); }

// Wrap the matched parts of each text-layer span in <mark>. Built with text
// nodes only, so PDF text is never parsed as HTML.
function highlightPage(n){
  const slot = pageEls[n]; if (!slot || !slot.textDivs.length) return;
  const model = textCache[n];
  slot.textDivs.forEach(d=>{ if (d.dataset.marked){ d.textContent = d.dataset.orig; delete d.dataset.marked; } });
  if (!find.q || !model) return;
  const pageMatches = find.matches.map((m,i)=>({...m, i})).filter(m=>m.page===n);
  if (!pageMatches.length) return;
  model.items.forEach((it, k)=>{
    const div = slot.textDivs[k]; if (!div) return;
    const ranges = [];
    for (const m of pageMatches){
      const s = Math.max(m.start, it.start), e = Math.min(m.end, it.end);
      if (s < e) ranges.push({ s:s-it.start, e:e-it.start, cur:m.i===find.idx });
    }
    if (!ranges.length) return;
    const str = div.textContent;
    div.dataset.orig = str; div.dataset.marked = "1";
    div.textContent = "";
    let pos = 0;
    for (const r of ranges){
      if (r.s > pos) div.appendChild(document.createTextNode(str.slice(pos, r.s)));
      const mk = document.createElement("mark");
      if (r.cur) mk.className = "cur";
      mk.textContent = str.slice(r.s, r.e);
      div.appendChild(mk);
      pos = r.e;
    }
    if (pos < str.length) div.appendChild(document.createTextNode(str.slice(pos)));
  });
}

// Toolbar find bar
const findInput = el("findInput");
let findT;
findInput.addEventListener("input", ()=>{ clearTimeout(findT); findT = setTimeout(()=>runFind(findInput.value), 250); });
findInput.addEventListener("keydown", e=>{
  if (e.key === "Enter"){
    e.preventDefault(); clearTimeout(findT);
    const q = findInput.value.trim();
    if (q !== find.q) runFind(q); else gotoMatch(find.idx + (e.shiftKey ? -1 : 1));
  } else if (e.key === "Escape"){ findInput.value = ""; clearFind(); findInput.blur(); }
});
el("findNext").onclick = ()=>{ if (findInput.value.trim() !== find.q) runFind(findInput.value); else gotoMatch(find.idx+1); };
el("findPrev").onclick = ()=>{ if (findInput.value.trim() !== find.q) runFind(findInput.value); else gotoMatch(find.idx-1); };

// Sidebar Search tab: per-page list of results
el("searchInput").addEventListener("keydown", e=>{ if(e.key==="Enter") runSearch(); });
async function runSearch(){
  const q = el("searchInput").value.trim(); const out = el("searchResults");
  const hint = t => { out.innerHTML = ""; const d = document.createElement("div"); d.className = "hint"; d.textContent = t; out.appendChild(d); };
  if (!pdfDoc){ hint("Open a PDF first."); return; }
  if (!q){ hint("Type and press Enter to search all pages."); return; }
  hint("Searching…");
  const matches = await computeMatches(q);
  if (!matches.length){ hint(`No matches for “${q}”.`); return; }
  const byPage = new Map();
  matches.forEach(m=>{ if (!byPage.has(m.page)) byPage.set(m.page, []); byPage.get(m.page).push(m); });
  hint(`${matches.length} match(es) on ${byPage.size} page(s)`);
  for (const [n, ms] of byPage){
    const text = textCache[n].text, m = ms[0];
    const s = Math.max(0, m.start-30), e = Math.min(text.length, m.end+40);
    const d = document.createElement("div"); d.className = "result";
    const pg = document.createElement("span"); pg.className = "pg"; pg.textContent = "p."+n;
    const snip = document.createElement("span"); snip.className = "snip";
    snip.append("…"+text.slice(s, m.start));
    const mk = document.createElement("mark"); mk.textContent = text.slice(m.start, m.end); snip.append(mk);
    snip.append(text.slice(m.end, e)+"…");
    d.append(pg, snip);
    d.onclick = ()=>{ findInput.value = q; runFind(q, { page:n }); };
    out.appendChild(d);
  }
}

// ================= ANNOTATIONS (shared by signatures and text) =================
function layoutAnnot(a){
  const s = effScale(), st = a.el.style;
  st.left = (a.x*s)+"px"; st.top = (a.y*s)+"px";
  if (a.type === "sig"){ st.width = (a.w*s)+"px"; st.height = (a.h*s)+"px"; }
  else a.el.querySelector(".txt").style.fontSize = (a.size*s)+"px";
}
function addAnnot(a){
  const slot = pageEls[a.page];
  a.el.classList.add("annot");
  slot.wrap.appendChild(a.el);
  annots.push(a);
  layoutAnnot(a);
  a.el.querySelector(".del").onclick = e=>{ e.stopPropagation(); removeAnnot(a); };
  return a;
}
function removeAnnot(a){ a.el.remove(); annots = annots.filter(x=>x!==a); }

// Drag from `handle` to move; drag the resize dot to resize (signatures) or change font size (text).
function makeDraggable(a, handle){
  let mode=null, sx,sy, ox,oy, ow,oh, osize, s;
  const down = (e, m)=>{
    mode = m; s = effScale();
    sx=e.clientX; sy=e.clientY; ox=a.x; oy=a.y; ow=a.w; oh=a.h; osize=a.size;
    if (a.type==="text"){ ow = a.el.offsetWidth / s; }
    e.target.setPointerCapture(e.pointerId); e.preventDefault(); e.stopPropagation();
  };
  handle.addEventListener("pointerdown", e=>{ if (!e.target.closest(".del,.resize")) down(e, "move"); });
  a.el.querySelector(".resize").addEventListener("pointerdown", e=> down(e, "resize"));
  const move = e=>{
    if(!mode) return;
    const dx=(e.clientX-sx)/s, dy=(e.clientY-sy)/s, slot = pageEls[a.page];
    if (mode==="move"){
      const bw = a.el.offsetWidth/s, bh = a.el.offsetHeight/s;
      a.x = Math.max(0, Math.min(slot.w1-bw, ox+dx));
      a.y = Math.max(0, Math.min(slot.h1-bh, oy+dy));
    } else if (a.type==="sig"){
      const nw = Math.max(40/s, ow+dx); a.w = nw; a.h = nw*(oh/ow);
    } else {
      a.size = Math.max(5, Math.min(72, osize * Math.max(0.2, (ow+dx)/ow)));
    }
    layoutAnnot(a);
  };
  const up = ()=> mode=null;
  [handle, a.el.querySelector(".resize")].forEach(h=>{ h.addEventListener("pointermove", move); h.addEventListener("pointerup", up); });
}

// ================= SIGNATURE =================
const sigModal = el("sigModal");
let sigTab = "draw", typeFont = "Sig Script";
const famCSS = n => `"${n}", cursive`;
// preload bundled signature fonts so the canvas can render them
["Sig Script","Sig Elegant","Sig Casual","Sig Classic"].forEach(n=>{ try{ document.fonts.load(`64px "${n}"`); }catch(_){} });
el("signBtn").onclick = ()=>{ if (!pdfDoc){ alert("Open a PDF first."); return; } setTextMode(false); sigModal.classList.add("show"); setupSigPad(); };
el("sigCancel").onclick = ()=> sigModal.classList.remove("show");
sigModal.addEventListener("click", e=>{ if(e.target===sigModal) sigModal.classList.remove("show"); });
document.querySelectorAll("[data-sigtab]").forEach(t=>{
  t.onclick = ()=>{
    sigTab = t.dataset.sigtab;
    document.querySelectorAll("[data-sigtab]").forEach(x=>x.classList.toggle("active", x===t));
    el("sigtab-draw").style.display = sigTab==="draw" ? "block":"none";
    el("sigtab-type").style.display = sigTab==="type" ? "block":"none";
  };
});
el("typeFonts").querySelectorAll(".ff").forEach(f=>{
  f.onclick = ()=>{ typeFont = f.dataset.font;
    el("typeFonts").querySelectorAll(".ff").forEach(x=>x.classList.toggle("active", x===f));
    el("sigType").style.fontFamily = famCSS(typeFont); };
});
el("sigType").style.fontFamily = famCSS(typeFont);
let sigCtx, drawing=false, hasInk=false;
function setupSigPad(){
  const c = el("sigPad"); const r = c.getBoundingClientRect();
  c.width = r.width; c.height = r.height;
  sigCtx = c.getContext("2d"); sigCtx.clearRect(0,0,c.width,c.height);
  sigCtx.lineWidth=2.5; sigCtx.lineCap="round"; sigCtx.lineJoin="round"; sigCtx.strokeStyle="#10131a"; hasInk=false;
}
function padPos(e){ const r=el("sigPad").getBoundingClientRect(); const t=e.touches?e.touches[0]:e; return {x:t.clientX-r.left, y:t.clientY-r.top}; }
el("sigPad").addEventListener("pointerdown", e=>{ drawing=true; const p=padPos(e); sigCtx.beginPath(); sigCtx.moveTo(p.x,p.y); e.preventDefault(); });
el("sigPad").addEventListener("pointermove", e=>{ if(!drawing)return; const p=padPos(e); sigCtx.lineTo(p.x,p.y); sigCtx.stroke(); hasInk=true; e.preventDefault(); });
["pointerup","pointerleave"].forEach(ev=> el("sigPad").addEventListener(ev, ()=> drawing=false));
el("sigClear").onclick = ()=> setupSigPad();

async function makeSignaturePNG(){
  if (sigTab==="draw"){ if(!hasInk) return null; return trimCanvas(el("sigPad")); }
  const txt = el("sigType").value.trim(); if(!txt) return null;
  const fam = `"${typeFont}"`, fs=84, pad=28;
  try{ await document.fonts.load(`${fs}px ${fam}`); }catch(_){}
  const c = document.createElement("canvas");
  const m=c.getContext("2d"); m.font=`${fs}px ${fam}`;
  c.width = Math.ceil(m.measureText(txt).width)+pad*2; c.height = Math.round(fs*1.9);
  const ctx=c.getContext("2d"); ctx.font=`${fs}px ${fam}`; ctx.fillStyle="#10131a"; ctx.textBaseline="middle";
  ctx.fillText(txt, pad, c.height/2); return c.toDataURL("image/png");
}
function trimCanvas(src){
  const ctx=src.getContext("2d"); const {width:w,height:h}=src;
  const d=ctx.getImageData(0,0,w,h).data; let top=h,left=w,right=0,bottom=0,found=false;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){ if(d[(y*w+x)*4+3]>10){found=true; if(x<left)left=x; if(x>right)right=x; if(y<top)top=y; if(y>bottom)bottom=y;} }
  if(!found) return null;
  const pad=8; left=Math.max(0,left-pad); top=Math.max(0,top-pad); right=Math.min(w,right+pad); bottom=Math.min(h,bottom+pad);
  const tw=right-left, th=bottom-top; const o=document.createElement("canvas"); o.width=tw; o.height=th;
  o.getContext("2d").drawImage(src,left,top,tw,th,0,0,tw,th); return o.toDataURL("image/png");
}
el("sigAdd").onclick = async ()=>{
  const png = await makeSignaturePNG();
  if(!png){ alert("Draw or type a signature first."); return; }
  sigModal.classList.remove("show"); placeSignature(png, currentPage);
};
function placeSignature(dataURL, pageNum){
  const slot = pageEls[pageNum]; if(!slot) return;
  const img = new Image();
  img.onload = ()=>{
    const w = Math.min(220/effScale(), slot.w1*0.4), h = w * (img.height/img.width);
    const ov = document.createElement("div");
    ov.className = "sig-overlay";
    const im = document.createElement("img"); im.src = dataURL;
    const del = document.createElement("div"); del.className = "del"; del.textContent = "×"; del.title = "Remove";
    const rs = document.createElement("div"); rs.className = "resize"; rs.title = "Drag to resize";
    ov.append(im, del, rs);
    const a = addAnnot({ type:"sig", page:pageNum, x:slot.w1*0.3, y:slot.h1*0.4, w, h, src:dataURL, el:ov });
    makeDraggable(a, ov);
  };
  img.src = dataURL;
}

// ================= TEXT =================
const TEXT_SIZE = 11;                       // default font size in PDF points
let textMode = false;
function setTextMode(on){
  textMode = on;
  document.body.classList.toggle("text-mode", on);
  el("textBtn").classList.toggle("active", on);
}
el("textBtn").onclick = ()=>{ if (!pdfDoc){ alert("Open a PDF first."); return; } setTextMode(!textMode); };

// In text mode, a click on a page drops a text box there (mode stays on, so you
// can fill several fields in a row; Esc or the Text button turns it off).
pagesEl.addEventListener("pointerdown", e=>{
  if (!textMode || e.button !== 0) return;
  const wrap = e.target.closest(".page-wrap");
  if (!wrap || e.target.closest(".annot")) return;
  e.preventDefault();
  const n = +wrap.dataset.page, r = wrap.getBoundingClientRect(), s = effScale();
  const x = (e.clientX - r.left)/s, y = (e.clientY - r.top)/s - TEXT_SIZE*0.6;
  placeText(n, x, Math.max(0, y));
});

function placeText(pageNum, x, y, value=""){
  const ov = document.createElement("div");
  ov.className = "txt-overlay";
  const grip = document.createElement("div"); grip.className = "grip"; grip.title = "Drag to move"; grip.textContent = "⠿";
  const txt = document.createElement("div"); txt.className = "txt"; txt.spellcheck = false;
  try { txt.contentEditable = "plaintext-only"; } catch(_) { txt.contentEditable = "true"; }
  if (txt.contentEditable !== "plaintext-only") txt.contentEditable = "true";
  txt.textContent = value;
  const del = document.createElement("div"); del.className = "del"; del.textContent = "×"; del.title = "Remove";
  const rs = document.createElement("div"); rs.className = "resize"; rs.title = "Drag to change text size";
  ov.append(grip, txt, del, rs);
  const a = addAnnot({ type:"text", page:pageNum, x, y, size:TEXT_SIZE, el:ov });
  makeDraggable(a, grip);
  // paste as plain text even where plaintext-only isn't supported
  txt.addEventListener("paste", e=>{ e.preventDefault(); document.execCommand("insertText", false, e.clipboardData.getData("text/plain")); });
  txt.addEventListener("keydown", e=>{ if (e.key==="Escape"){ e.stopPropagation(); txt.blur(); } });
  txt.addEventListener("blur", ()=>{ if (!annotText(a)) removeAnnot(a); });
  txt.focus();
  return a;
}
const annotText = a => (a.el.querySelector(".txt").innerText || "").replace(/ /g," ").replace(/\n+$/,"");

// Distance from the top of a text line to its baseline, as a fraction of font size,
// measured in the browser so the saved text sits where it was shown.
let baselineRatio = null;
function measureBaseline(){
  if (baselineRatio != null) return baselineRatio;
  const holder = document.createElement("div");
  holder.className = "txt-overlay"; holder.style.cssText = "left:-9999px;top:0;visibility:hidden";
  const box = document.createElement("div");
  box.className = "txt"; box.style.fontSize = "100px";
  box.textContent = "Hg";
  const probe = document.createElement("span");
  probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
  box.appendChild(probe);
  holder.appendChild(box);
  document.body.appendChild(holder);
  baselineRatio = (probe.getBoundingClientRect().top - box.getBoundingClientRect().top) / 100;
  holder.remove();
  return baselineRatio;
}

// Render a text box to PNG, for characters the standard PDF fonts can't encode.
function textToPNG(a, text){
  const k = 4, fs = a.size*k, lh = fs*1.2, lines = text.split("\n");
  const c = document.createElement("canvas"), m = c.getContext("2d");
  const font = `${fs}px Helvetica, Arial, sans-serif`;
  m.font = font;
  c.width = Math.ceil(Math.max(1, ...lines.map(l=>m.measureText(l).width))) + 2;
  c.height = Math.ceil(lh*lines.length);
  const ctx = c.getContext("2d"); ctx.font = font; ctx.fillStyle = "#10131a"; ctx.textBaseline = "alphabetic";
  lines.forEach((l,i)=> ctx.fillText(l, 0, i*lh + measureBaseline()*fs));
  return { url:c.toDataURL("image/png"), w:c.width/k, h:c.height/k };
}

// ================= SAVE / DOWNLOAD =================
// Returns the bytes to download: the untouched original when nothing was added,
// otherwise a copy with signatures and text drawn onto the pages.
async function buildPdfBytes(){
  const items = annots.filter(a => a.type==="sig" || annotText(a));
  if (!items.length) return new Uint8Array(originalBytes);
  const { PDFDocument, StandardFonts, rgb } = PDFLib;
  const doc = await PDFDocument.load(originalBytes);
  const pages = doc.getPages();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0x10/255, 0x13/255, 0x1a/255);
  for (const a of items){
    const page = pages[a.page-1], slot = pageEls[a.page];
    const box = page.getCropBox();
    const rx = box.width/slot.w1, ry = box.height/slot.h1;
    const X = u => box.x + u*rx, Y = u => box.y + box.height - u*ry;   // page units → PDF coords
    const drawPng = async (url, x, y, w, h)=>{
      const png = await doc.embedPng(await (await fetch(url)).arrayBuffer());
      page.drawImage(png, { x:X(x), y:Y(y+h), width:w*rx, height:h*ry });
    };
    if (a.type === "sig"){ await drawPng(a.src, a.x, a.y, a.w, a.h); continue; }
    const text = annotText(a);
    try{
      font.encodeText(text.replace(/\n/g,""));            // throws on characters Helvetica can't encode
      page.drawText(text, { x:X(a.x), y:Y(a.y + measureBaseline()*a.size), size:a.size*rx,
        font, color:ink, lineHeight:a.size*1.2*rx });
    }catch(_){
      const im = textToPNG(a, text);
      await drawPng(im.url, a.x, a.y, im.w, im.h);
    }
  }
  return await doc.save();
}
function downloadName(){
  const base = docName.replace(/\.pdf$/i,"");
  if (annots.some(a=>a.type==="sig")) return base + "-signed.pdf";
  if (annots.some(a=>a.type==="text" && annotText(a))) return base + "-filled.pdf";
  return base + ".pdf";
}
async function downloadPdf(){
  if (!originalBytes) return;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  progress(0.2);
  try{
    const out = await buildPdfBytes();
    progress(0.7);
    const blob = new Blob([out], {type:"application/pdf"});
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = downloadName(); a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href), 1000);
  }catch(err){
    alert("Couldn't save this PDF: " + (err.message || err));
  }finally{ progress(1); }
}
el("saveBtn").onclick = downloadPdf;

// ================= KEYBOARD =================
document.addEventListener("keydown", e=>{
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "f"){ e.preventDefault(); findInput.focus(); findInput.select(); }
  else if (mod && e.key.toLowerCase() === "s"){ e.preventDefault(); downloadPdf(); }
  else if (e.key === "Escape"){ if (textMode) setTextMode(false); if (sigModal.classList.contains("show")) sigModal.classList.remove("show"); }
});

// Re-fit on resize
let rT;
window.addEventListener("resize", ()=>{ if (!pdfDoc) return; clearTimeout(rT); rT = setTimeout(async ()=>{ await computeFit(); await resizeWraps(); }, 200); });
