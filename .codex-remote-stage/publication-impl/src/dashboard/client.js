const $=(s)=>document.querySelector(s);
// "潜艇→QT" 替换规则已移至后端数据层处理（项目规范：潜艇展示统一缩写为QT）
const esc=(s)=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const num=(n)=>Number(n||0).toLocaleString();
const pct=(n)=>((n||0)*100).toFixed(1)+'%';
const short=(u)=>{try{const x=new URL(u);return x.host+x.pathname.slice(0,44)}catch{return u}};
const time=(t)=>{if(!t)return '-';const d=new Date(t);return isNaN(d)?esc(t):d.toLocaleString('zh-CN',{hour12:false})};
const dur=(ms)=>{ms=ms||0;if(ms<1000)return ms+'ms';const s=ms/1000;if(s<60)return s.toFixed(1)+'s';return (s/60).toFixed(1)+'m'};
const dash='<span class="muted">-</span>';
const link=(u,t)=>u?`<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t||short(u))}</a>`:dash;

function kpi(label,value,cls,sub){return `<div class="card kpi"><div class="label">${label}</div><div class="value ${cls||''}">${value}</div><div class="sub">${sub||''}</div></div>`}
function bars(el,rows,label,collapseAfter){
  if(!rows.length){el.innerHTML='<div class="empty">暂无数据</div>';return}
  const max=Math.max(1,...rows.map(r=>r.count));
  // 长列表默认只展示前 collapseAfter 项，其余点击「展开全部」查看（展开状态跨刷新保留在容器 class 上）。
  const n=(collapseAfter&&rows.length>collapseAfter+1)?collapseAfter:rows.length;
  let html=rows.map((r,i)=>`<div class="bar${i>=n?' bar-hidden':''}"><span class="k" title="${esc(label(r))}">${esc(label(r))}</span><span class="track"><span class="fill" style="width:${(r.count/max*100).toFixed(1)}%"></span></span><span class="v">${num(r.count)}</span></div>`).join('');
  if(rows.length>n) html+=`<div class="bar-toggle" onclick="barsToggle(this)" data-more="${rows.length-n}">${el.classList.contains('bars-open')?'收起 ▲':'展开全部 +'+(rows.length-n)+' ▼'}</div>`;
  el.innerHTML=html;
}
function barsToggle(t){
  const box=t.parentElement, open=box.classList.toggle('bars-open');
  t.textContent=open?'收起 ▲':'展开全部 +'+t.dataset.more+' ▼';
}
// 领域分布：把子域归堆到父域下缩进展示（父域的合计已含子域，无需再求和）。
function domainRows(df){
  const byId={}; df.forEach(d=>byId[d.domainId]=d);
  const kidsBy={}; df.forEach(d=>{ if(d.parentId&&byId[d.parentId]){(kidsBy[d.parentId]=kidsBy[d.parentId]||[]).push(d);} });
  const tops=df.filter(d=>!d.parentId||!byId[d.parentId]).slice().sort((a,b)=>b.total-a.total);
  const row=(d,child)=>`<tr><td style="padding-left:${child?28:10}px">${child?'<span class="muted">↳ </span>':''}<b>${esc(d.nameZh)}</b>${(!child&&kidsBy[d.domainId])?' <span class="muted" style="font-weight:400;font-size:11px">含子域</span>':''}</td><td class="muted">${esc(d.domainId)}</td><td class="muted">${esc(d.parentId||'')||dash}</td><td>${num(d.software)}</td><td>${num(d.protocol)}</td><td>${num(d.hardware)}</td><td><b>${num(d.total)}</b></td></tr>`;
  const rows=[];
  tops.forEach(p=>{ rows.push(row(p,false)); (kidsBy[p.domainId]||[]).slice().sort((a,b)=>b.total-a.total).forEach(k=>rows.push(row(k,true))); });
  return rows;
}
function synth(rows){return rows.map(r=>({count:r.count,k:r.k}));}
function fill(id,rows,cols){
  const tb=$('#'+id+' tbody');
  if(!rows.length){tb.innerHTML=`<tr><td colspan="${cols}" class="empty">暂无数据</td></tr>`;return}
  tb.innerHTML=rows.join('');
}
function filterTable(id,q){
  q=q.trim().toLowerCase();
  document.querySelectorAll('#'+id+' tbody tr').forEach(tr=>{
    tr.style.display=!q||tr.textContent.toLowerCase().includes(q)?'':'none';
  });
}
// tabs（当前 tab 持久化到 localStorage，刷新后保持）
function setTab(view){
  const t=document.querySelector('.tab[data-view="'+view+'"]');
  if(!t||!$('#view-'+view)) return false;
  document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
  t.classList.add('active');
  $('#view-'+view).classList.add('active');
  return true;
}
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  if(setTab(t.dataset.view)){ try{ localStorage.setItem('ds.tab',t.dataset.view); }catch(e){} }
});
try{ const savedTab=localStorage.getItem('ds.tab'); if(savedTab) setTab(savedTab); }catch(e){}

// ===== 顶部大导航切换（同样持久化） =====
let curPage='dashboard';
function setPage(page){
  const b=document.querySelector('.nav-btn[data-page="'+page+'"]');
  if(!b||!$('#page-'+page)) return false;
  document.querySelectorAll('.nav-btn').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.page').forEach(x=>x.classList.remove('active'));
  b.classList.add('active');
  curPage=page;
  $('#page-'+page).classList.add('active');
  if(page==='chat') initChat();
  return true;
}
document.querySelectorAll('.nav-btn').forEach(b=>b.onclick=()=>{
  if(setPage(b.dataset.page)){ try{ localStorage.setItem('ds.page',b.dataset.page); }catch(e){} }
});
try{ const savedPage=localStorage.getItem('ds.page'); if(savedPage) setPage(savedPage); }catch(e){}

// 问答页：懒加载内嵌的 Open WebUI（端口从 data 属性注入，默认 8890）
function initChat(){
  const f=$('#chat-frame');
  if(!f.src){
    const chatPort=f.dataset.chatPort||'8890';
    f.src=location.protocol+'//'+location.hostname+':'+chatPort+'/';
  }
}


// ===== 功能3：GitHub / 协议 摘要（内嵌看板软件页 & 协议页）=====
const jarr=(j)=>{try{const a=JSON.parse(j||'[]');return Array.isArray(a)?a:[]}catch{return[]}};
// 软件/协议表格分页：一次只加载一页，该页每行的摘要随页返回。
const ghMap={}, protoMap={}, agMap={};
// 领域感知摘要：随分页返回，按 canonical 缓存该实体在当前选中领域下的摘要。
const domSw={}, domPr={}, domHw={};
const expandedSw=new Set(), expandedPr=new Set(), expandedAg=new Set(), expandedHw=new Set();
const pg={sw:{offset:0,limit:50,total:0,q:'',domain:'all',port:'all'},pr:{offset:0,limit:50,total:0,q:'',domain:'all'},hw:{offset:0,limit:50,total:0,q:'',domain:'all'}};
const pgApi={sw:'/api/software/page',pr:'/api/protocol/page',hw:'/api/hardware/page'};
async function loadPage(id){
  const p=pg[id];
  let r;
  try{ r=await(await fetch(pgApi[id]+'?offset='+p.offset+'&limit='+p.limit+'&domain='+encodeURIComponent(p.domain||'all')+'&port='+encodeURIComponent(p.port||'all')+'&q='+encodeURIComponent(p.q))).json(); }catch(e){ return; }
  p.total=r.total||0;
  const rows=r.rows||[];
  if(id==='sw'){
    rows.forEach(x=>{ghMap[x.canonical]=x.summary||null;domSw[x.canonical]=x.domainSummary||null;});
    // 行内场（仓库/主页/vendor/语言/类别）已由后端合并（摘要优先、实体兜底），与详情卡片同源，前端直接展示。
    fill('sw',rows.map(x=>{const mk=x.hasSummary?' <span class="badge b-good" style="font-size:9px">摘要</span>':'';const dm=dsBadge(x.domainSummary);
      return `<tr data-canon="${esc(x.canonical)}"><td title="${esc(x.canonical)}"><span class="muted tri">▸</span> <b>${esc(x.canonical)}</b>${mk}${dm}</td><td><span class="badge b-accent">${esc(x.category||'其他')}</span></td><td>${portBadge(x.hasNetworkPort)||dash}</td><td>${esc(x.vendor||'')||dash}</td><td>${esc(x.lang||'')||dash}</td><td>${link(x.repoUrl)}</td><td>${link(x.homepage)}</td><td>${num(x.mentionCount)}</td><td>${num(x.instanceCount)}</td></tr>`}),9);
    bindRowInteract('sw'); reapplyDetails('sw',expandedSw);
  }else if(id==='pr'){
    rows.forEach(x=>{protoMap[x.canonical]=x.summary||null;domPr[x.canonical]=x.domainSummary||null;});
    fill('pr',rows.map(x=>{const s=x.summary;const mk=(s&&s.status==='ok')?'<span class="badge b-good">有摘要</span>':dash;const dm=dsBadge(x.domainSummary);return `<tr data-canon="${esc(x.canonical)}"><td><span class="muted tri">▸</span> <b>${esc(x.canonical)}</b>${dm}</td><td><span class="badge b-purple">${esc(x.category||'其他')}</span></td><td>${num(x.mentionCount)}</td><td>${mk}</td></tr>`}),4);
    bindRowInteract('pr'); reapplyDetails('pr',expandedPr);
  }else{
    rows.forEach(x=>{domHw[x.canonical]=x.domainSummary||null;});
    fill('hw',rows.map(x=>{const dm=dsBadge(x.domainSummary);return `<tr data-canon="${esc(x.canonical)}"><td title="${esc(x.canonical)}"><span class="muted tri">▸</span> <b>${esc(x.canonical)}</b>${dm}</td><td><span class="badge b-warn">${esc(x.category||'其他')}</span></td><td>${esc(x.vendor||'')||dash}</td><td>${link(x.homepage)}</td><td>${num(x.mentionCount)}</td></tr>`}),5);
    bindRowInteract('hw'); reapplyDetails('hw',expandedHw);
  }
  const pages=Math.max(1,Math.ceil(p.total/p.limit)), cur=Math.min(pages,Math.floor(p.offset/p.limit)+1);
  $('#pg-'+id).textContent='第 '+cur+'/'+pages+' 页 · 共 '+num(p.total)+' 条';
  $('#pg-'+id+'-prev').disabled=p.offset<=0;
  $('#pg-'+id+'-next').disabled=p.offset+p.limit>=p.total;
}
function pageDomain(id,v){ pg[id].domain=v||'all'; pg[id].offset=0; loadPage(id); }
function pagePort(id,v){ pg[id].port=v||'all'; pg[id].offset=0; loadPage(id); }
// 领域下拉：一次拉取，填充软件/协议/硬件三个筛选框。
let domsLoaded=false;
async function loadDomains(){
  if(domsLoaded)return; domsLoaded=true;
  let list=[]; try{ list=(await(await fetch('/api/domains')).json()).domains||[]; }catch(e){ domsLoaded=false; return; }
  const opts='<option value="all">全部领域</option>'+list.map(d=>'<option value="'+esc(d.domainId)+'">'+esc(d.nameZh)+'</option>').join('');
  ['dom-sw','dom-pr','dom-hw'].forEach(id=>{const el=$('#'+id); if(el)el.innerHTML=opts;});
}
function pageMove(id,d){
  const p=pg[id];
  const no=p.offset+d*p.limit;
  if(no<0||no>=p.total)return;
  p.offset=no; loadPage(id);
}
// 搜索按钮 / Enter 显式触发过滤（输入过程不自动搜索）。
function pageSearch(id){
  const el=$('#q-'+id);
  const q=el?el.value:'';
  if(id==='as'||id==='ag'){ filterTable(id,q); return; }
  pg[id].q=q.trim(); pg[id].offset=0; loadPage(id);
}
['sw','pr','hw','as','ag'].forEach(id=>{
  const el=$('#q-'+id);
  if(el) el.addEventListener('keydown',(e)=>{ if(e.key==='Enter'){ e.preventDefault(); pageSearch(id); } });
});
async function fetchGh(canon){
  if(canon in ghMap) return ghMap[canon];
  try{ const r=await(await fetch('/api/github/get?canonical='+encodeURIComponent(canon))).json();
    ghMap[canon]=r.row||null; }catch(e){ return null; }
  return ghMap[canon];
}
async function fetchProto(canon){
  if(canon in protoMap) return protoMap[canon];
  try{ const r=await(await fetch('/api/protocol/get?canonical='+encodeURIComponent(canon))).json();
    protoMap[canon]=r.row||null; }catch(e){ return null; }
  return protoMap[canon];
}
async function fetchAgg(u){
  if(u in agMap) return agMap[u];
  try{ const r=await(await fetch('/api/aggregator/get?url='+encodeURIComponent(u))).json();
    agMap[u]=r.row||null; }catch(e){ return null; }
  return agMap[u];
}
const portBadge=(v)=>v==1?'<span class="badge b-good">有网口</span>':(v==0?'<span class="badge">无网口</span>':'');
const srcLabel=(s)=>({github_readme:'GitHub README',agentic_search:'联网搜索',github:'GitHub README',pages:'页面正文'}[s]||s);
const srcBadge=(s)=>s?'<span class="badge '+(s==='github_readme'||s==='github'?'b-accent':'b-warn')+'">来源:'+esc(srcLabel(s))+'</span>':'';
const starBadge=(n)=>(n!=null&&n>0)?'<span class="badge b-warn">★ '+num(n)+'</span>':'';
const confBadge=(c)=>(c!=null)?'<span class="badge">信心 '+(Math.round(c*100))+'%</span>':'';

// 领域感知摘要：行内小徽标 + 展开块（说明该实体在当前所选领域下的应用）。
const dsBadge=(ds)=>(ds&&ds.status==='ok'&&ds.summary)?' <span class="badge b-pink" style="font-size:9px">领域摘要</span>':'';
function domBlockHtml(ds){
  if(!ds||ds.status!=='ok'||!ds.summary) return '';
  const srcs=jarr(ds.sources);
  return '<div class="gh-one"><span class="badge b-pink">'+esc(ds.nameZh||ds.domainId||'领域')+' · 应用</span></div>'+
    (ds.purpose?'<div class="gh-one"><b>'+esc(ds.purpose)+'</b></div>':'')+
    '<div class="gh-sum">'+esc(ds.summary)+'</div>'+
    (srcs.length?'<div class="gh-meta">'+srcs.slice(0,6).map(s=>'<span class="badge">来源:'+esc(s)+'</span>').join('')+'</div>':'');
}
// 硬件展开：硬件无通用摘要源，仅展示领域感知摘要。
function hwDetailHtml(canon){
  const b=domBlockHtml(domHw[canon]);
  return b || '<span class="muted">暂无领域摘要 —— 运行领域摘要跑批后生成。</span>';
}
// 展开行内容
function ghDetailHtml(canon){
  const g=ghMap[canon];
  const dsb=domBlockHtml(domSw[canon]);
  if(!g||g.status!=='ok'||(!g.summary&&!g.purpose)) return dsb || '<span class="muted">暂无摘要 —— 下次爬取到该软件时会自动生成。</span>';
  const protos=jarr(g.protocols), ports=jarr(g.defaultPorts), deploy=jarr(g.deployment), tech=jarr(g.techStack), hw=jarr(g.hardware);
  let h=dsb;
  if(g.purpose) h+='<div class="gh-one"><b>'+esc(g.purpose)+'</b></div>';
  if(g.summary) h+='<div class="gh-sum">'+esc(g.summary)+'</div>';
  h+='<div class="gh-meta">'+
    (g.category?'<span class="badge b-purple">'+esc(g.category)+'</span>':'')+
    portBadge(g.hasNetworkPort)+
    protos.map(p=>'<span class="badge b-accent">'+esc(p)+'</span>').join('')+
    (ports.length?'<span class="badge b-warn">端口 '+esc(ports.join('/'))+'</span>':'')+
    tech.map(t=>'<span class="badge b-purple">'+esc(t)+'</span>').join('')+
    hw.map(t=>'<span class="badge">'+esc(t)+'</span>').join('')+
    deploy.map(d=>'<span class="badge">'+esc(d)+'</span>').join('')+
    (g.license?'<span class="badge">'+esc(g.license)+'</span>':'')+
    starBadge(g.stars)+
    (g.lastActive?'<span class="badge">活跃 '+esc(g.lastActive)+'</span>':'')+
    (g.vendor?'<span class="badge">'+esc(g.vendor)+'</span>':'')+
    srcBadge(g.source)+confBadge(g.confidence)+
    (g.repoUrl?' '+link(g.repoUrl,'仓库'):'')+
    (g.homepage?' '+link(g.homepage,'主页'):'')+'</div>';
  return h;
}
function protoDetailHtml(canon){
  const p=protoMap[canon];
  const dsb=domBlockHtml(domPr[canon]);
  if(!p||p.status!=='ok'||!p.summary) return dsb || '<span class="muted">暂无摘要 —— 下次爬取到该协议时会自动生成。</span>';
  const bands=jarr(p.bands), uses=jarr(p.uses), sw=jarr(p.relatedSoftware);
  return dsb+'<div class="gh-sum">'+esc(p.summary)+'</div><div class="gh-meta">'+
    (p.category?'<span class="badge b-purple">'+esc(p.category)+'</span>':'')+
    bands.map(b=>'<span class="badge b-accent">'+esc(b)+'</span>').join('')+
    uses.map(u=>'<span class="badge">'+esc(u)+'</span>').join('')+
    (sw.length?'<span class="badge b-good">软件：'+esc(sw.join('、'))+'</span>':'')+'</div>';
}
function agDetailHtml(u){
  const a=agMap[u];
  if(!a||a.status!=='ok'||!a.summary) return '<span class="muted">暂无摘要 —— 下次爬取到该聚合站时会自动生成。</span>';
  const sw=jarr(a.listsSoftware), cov=jarr(a.coverage);
  let h='';
  if(a.purpose) h+='<div class="gh-one"><b>'+esc(a.purpose)+'</b></div>';
  h+='<div class="gh-sum">'+esc(a.summary)+'</div><div class="gh-meta">'+
    (a.aggType?'<span class="badge b-pink">'+esc(a.aggType)+'</span>':'')+
    sw.map(s=>'<span class="badge b-accent">'+esc(s)+'</span>').join('')+
    cov.map(c=>'<span class="badge">'+esc(c)+'</span>').join('')+
    (a.url?' '+link(a.url,'站点'):'')+'</div>';
  return h;
}
// 硬件领域摘要随分页内联返回并缓存到 domHw，无需再请求；fetch 直接兑现缓存值。
const fetchHw=async(canon)=>domHw[canon];
const detailMaps={sw:ghMap,pr:protoMap,ag:agMap,hw:domHw};
const detailFetch={sw:fetchGh,pr:fetchProto,ag:fetchAgg,hw:fetchHw};
const detailHtml={sw:ghDetailHtml,pr:protoDetailHtml,ag:agDetailHtml,hw:hwDetailHtml};
const expandedSets={sw:expandedSw,pr:expandedPr,ag:expandedAg,hw:expandedHw};
// 详情卡片（双击）
async function openCard(tableId,canon){
  $('#modal-body').innerHTML='<h3>'+esc(canon)+'</h3><div class="muted">加载中…</div>';
  $('#modal').classList.add('show');
  let html;
  if(tableId==='sw'){
    const g=(await fetchGh(canon))||{};
    const protos=jarr(g.protocols), ports=jarr(g.defaultPorts), deploy=jarr(g.deployment), tech=jarr(g.techStack), hw=jarr(g.hardware), kw=jarr(g.keywords);
    html='<h3>'+esc(canon)+'</h3><div class="kv">'+
      '<span class="kk">类别</span><span>'+(esc(g.category||'')||dash)+'</span>'+
      '<span class="kk">仓库</span><span>'+(g.repoUrl?link(g.repoUrl):dash)+'</span>'+
      '<span class="kk">主页</span><span>'+(g.homepage?link(g.homepage):dash)+'</span>'+
      '<span class="kk">作者/组织</span><span>'+(esc(g.vendor||'')||dash)+'</span>'+
      '<span class="kk">技术栈</span><span>'+(esc(tech.join('、')||g.language||'')||dash)+'</span>'+
      '<span class="kk">硬件</span><span>'+(esc(hw.join('、'))||dash)+'</span>'+
      '<span class="kk">部署</span><span>'+(esc(deploy.join('、'))||dash)+'</span>'+
      '<span class="kk">许可证</span><span>'+(esc(g.license||'')||dash)+'</span>'+
      '<span class="kk">网口</span><span>'+(portBadge(g.hasNetworkPort)||dash)+'</span>'+
      '<span class="kk">默认端口</span><span>'+(esc(ports.join('/'))||dash)+'</span>'+
      '<span class="kk">协议</span><span>'+(esc(protos.join('、'))||dash)+'</span>'+
      '<span class="kk">Stars</span><span>'+(g.stars!=null?num(g.stars):dash)+'</span>'+
      '<span class="kk">最近活跃</span><span>'+(esc(g.lastActive||'')||dash)+'</span>'+
      '<span class="kk">关键词</span><span>'+(esc(kw.join('、'))||dash)+'</span>'+
      '<span class="kk">来源/信心</span><span>'+(srcBadge(g.source)||dash)+' '+(g.confidence!=null?(Math.round(g.confidence*100)+'%'):'')+'</span></div>'+
      '<div class="msum">'+(esc(g.purpose||'')?('<b>'+esc(g.purpose)+'</b><br>'):'')+esc(g.summary||'暂无摘要')+'</div>'+
      (domBlockHtml(domSw[canon])||'<div class="msum muted">暂无领域关联摘要 —— 有领域标签的实体由回填跑批自动生成；本实体尚未归入任何领域（规则未命中关键词）。</div>');
  }else if(tableId==='ag'){
    const a=(await fetchAgg(canon))||{};
    const sw=jarr(a.listsSoftware), cov=jarr(a.coverage);
    html='<h3>'+esc(a.domain||canon)+'</h3><div class="kv">'+
      '<span class="kk">类型</span><span>'+(esc(a.aggType||'')||dash)+'</span>'+
      '<span class="kk">聚合软件</span><span>'+(esc(sw.join('、'))||dash)+'</span>'+
      '<span class="kk">覆盖</span><span>'+(esc(cov.join('、'))||dash)+'</span>'+
      '<span class="kk">URL</span><span>'+(a.url?link(a.url):dash)+'</span></div>'+
      '<div class="msum">'+(esc(a.purpose||'')?('<b>'+esc(a.purpose)+'</b><br>'):'')+esc(a.summary||'暂无摘要')+'</div>';
  }else if(tableId==='hw'){
    const ds=domHw[canon];
    html='<h3>'+esc(canon)+'</h3>'+(domBlockHtml(ds)||'<div class="msum muted">暂无领域摘要 —— 运行领域摘要跑批后生成。</div>');
  }else{
    const p=(await fetchProto(canon))||{};
    const bands=jarr(p.bands), uses=jarr(p.uses), sw=jarr(p.relatedSoftware);
    html='<h3>'+esc(canon)+'</h3><div class="kv">'+
      '<span class="kk">类别</span><span>'+(esc(p.category||'')||dash)+'</span>'+
      '<span class="kk">频段</span><span>'+(esc(bands.join('、'))||dash)+'</span>'+
      '<span class="kk">用途</span><span>'+(esc(uses.join('、'))||dash)+'</span>'+
      '<span class="kk">常配软件</span><span>'+(esc(sw.join('、'))||dash)+'</span></div>'+
      '<div class="msum">'+(esc(p.purpose||'')?('<b>'+esc(p.purpose)+'</b><br>'):'')+esc(p.summary||'暂无摘要')+'</div>'+
      (domBlockHtml(domPr[canon])||'<div class="msum muted">暂无领域关联摘要 —— 有领域标签的实体由回填跑批自动生成；本实体尚未归入任何领域（规则未命中关键词）。</div>');
  }
  $('#modal-body').innerHTML=html;
}
function closeCard(){ $('#modal').classList.remove('show'); }
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeCard();});

// 单击展开 / 双击卡片（事件委托，兼容 5s 重绘）
function insertDetail(tableId,tr,canon){
  tr.classList.add('open'); // 展开时小三角转为向下
  if(tr.nextElementSibling&&tr.nextElementSibling.classList.contains('detail-row'))return;
  const cols=tr.children.length;
  const dr=document.createElement('tr'); dr.className='detail-row'; dr.dataset.for=canon;
  const cached=canon in detailMaps[tableId];
  dr.innerHTML='<td colspan="'+cols+'"><div class="dwrap">'+(cached?detailHtml[tableId](canon):'<span class="muted">加载中…</span>')+'</div></td>';
  tr.after(dr);
  if(!cached){
    detailFetch[tableId](canon).then(()=>{
      if(dr.isConnected) dr.innerHTML='<td colspan="'+cols+'"><div class="dwrap">'+detailHtml[tableId](canon)+'</div></td>';
    });
  }
}
function toggleDetail(tableId,tr){
  const canon=tr.dataset.canon; if(!canon)return;
  const set=expandedSets[tableId];
  const nx=tr.nextElementSibling;
  if(nx&&nx.classList.contains('detail-row')){ nx.remove(); set.delete(canon); tr.classList.remove('open'); return; }
  set.add(canon); insertDetail(tableId,tr,canon);
}
function reapplyDetails(tableId,set){
  document.querySelectorAll('#'+tableId+' tbody tr[data-canon]').forEach(tr=>{
    if(set.has(tr.dataset.canon)) insertDetail(tableId,tr,tr.dataset.canon);
  });
}
function bindRowInteract(tableId){
  const tb=$('#'+tableId+' tbody'); if(!tb||tb.dataset.bound)return; tb.dataset.bound='1';
  let timer=null;
  tb.addEventListener('click',e=>{
    if(e.target.closest('a'))return;
    const tr=e.target.closest('tr[data-canon]'); if(!tr)return;
    clearTimeout(timer); timer=setTimeout(()=>toggleDetail(tableId,tr),230);
  });
  tb.addEventListener('dblclick',e=>{
    const tr=e.target.closest('tr[data-canon]'); if(!tr)return;
    clearTimeout(timer); openCard(tableId,tr.dataset.canon);
  });
}

const statBadge=(s)=>{const m={online:'b-good',offline:'b-bad'};return `<span class="badge ${m[s]||''}">${esc(s||'unknown')}</span>`};
const accessBadge=(a)=>{const m={open:'b-good',login:'b-warn'};return `<span class="badge ${m[a]||''}">${esc(a||'unknown')}</span>`};

async function tick(){
  let s;
  try{ s=await (await fetch('/api/snapshot?recent=200')).json(); }
  catch(e){ $('#ts').textContent='连接失败，重试中…'; return; }
  let publication=null;
  try{ publication=await (await fetch('/api/publication')).json(); }catch(e){}
  $('#ts').textContent='更新于 '+time(s.generatedAt);
  if(s.db)$('#db').textContent=s.db;
  const c=s.costs||{llmUsd:0,tokensIn:0,tokensOut:0,serperCalls:0};
  $('#cost').innerHTML='token 费用 <b>$'+c.llmUsd.toFixed(2)+'</b>\u2002·\u2002Serper 调用 <b>'+num(c.serperCalls)+'</b> 次';
  const pubLabels={healthy:'发布正常',publishing:'发布中',pending:'等待首次发布',delayed:'发布延迟',unconfigured:'未配置'};
  const pubClasses={healthy:'pub-good',publishing:'pub-good',pending:'pub-warn',delayed:'pub-bad',unconfigured:'pub-warn'};
  const pubSources=publication&&Array.isArray(publication.sources)?publication.sources:[];
  const pubBacklog=pubSources.reduce((sum,source)=>sum+Number(source.backlog||0),0);
  const pubPill=$('#publication');
  if(pubPill){
    const health=publication&&publication.health||'unconfigured';
    pubPill.className='pill '+(pubClasses[health]||'pub-warn');
    pubPill.textContent=(pubLabels[health]||health)+(pubBacklog?' · 积压 '+num(pubBacklog):'');
  }
  const f=s.frontier,p=s.pages,sw=s.software,pr=s.protocols,as=s.assets,ag=s.aggregators,ex=s.extraction,kw=s.keywords||{total:0,done:0,pending:0,skipped:0};

  $('#kpis').innerHTML=[
    kpi('软件/代码',num(sw.total),'accent',`带仓库 ${num(sw.withRepo)} · 待复核 ${num(sw.needsReview)}`),
    kpi('协议',num(pr.total),'purple',pr.byCategory.length+' 类'),
    kpi('资产（可达实例）',num(as.total),'good',`带端口 ${num(as.withPort)} · 带IP ${num(as.withIp)}`),
    kpi('聚合站',num(ag.total),'pink',ag.byType.map(x=>x.aggType).slice(0,3).join(' / ')||'-'),
    kpi('已抽取页',num(ex.total),'',`相关 ${num(ex.relevantAbove)} · 低相关 ${num(ex.relevantBelow)}`),
    kpi('已抓页面',num(p.total),'',`Keep ${num(p.keep)} · 待抽 ${num(p.extractionBacklog)}`),
    kpi('检索词已搜（含自动扩展）',num(kw.done),'accent',`待搜 ${num(kw.pending)} · 翻满10页 ${num(kw.fullyPaged||0)} · 累计 ${num(kw.total)}`),
  ].join('');

  const hw=s.hardware||{total:0,byCategory:[]};
  $('#tab-sw').textContent=num(sw.total);
  $('#tab-pr').textContent=num(pr.total);
  $('#tab-hw').textContent=num(hw.total);
  $('#tab-as').textContent=num(as.total);
  $('#tab-ag').textContent=num(ag.total);
  $('#tab-dm').textContent=num((s.domainFacet||[]).length);
  bars($('#hwByCat'),hw.byCategory||[],(r)=>r.category,6);
  const df=s.domainFacet||[];
  fill('dm',domainRows(df),7);
  loadDomains();

  // 软件
  bars($('#swByCat'),sw.byCategory,(r)=>r.category,6);
  bars($('#swMeta'),synth([
    {k:'有代码仓库',count:sw.withRepo},{k:'待人工复核',count:sw.needsReview},{k:'软件总数',count:sw.total},
  ]),(r)=>r.k);
  // 软件/协议表格改由分页接口 loadPage 驱动，这里只刷新统计图。

  // 协议
  bars($('#prByCat'),pr.byCategory,(r)=>r.category,6);

  // 资产
  bars($('#asBySw'),as.bySoftware,(r)=>r.software,6);
  bars($('#asInfo'),synth([
    {k:'带端口',count:as.withPort},{k:'带IP',count:as.withIp},
    {k:'抽取在线',count:as.online},{k:'抽取离线',count:as.offline},{k:'状态未知',count:as.unknown},
  ]),(r)=>r.k);
  fill('as',s.assetList.map(x=>`<tr><td title="${esc(x.software)}"><b>${esc(x.software||'(未知)')}</b></td><td title="${esc(x.url)}">${link(x.url)}</td><td>${esc(x.host||'')||dash}</td><td>${x.port??dash}</td><td>${esc(x.ip||'')||dash}</td><td>${esc(x.version||'')||dash}</td><td>${esc(x.operator||'')||dash}</td><td title="${esc(x.location)}">${esc(x.location||'')||dash}</td><td>${accessBadge(x.access)}</td><td>${statBadge(x.onlineStatus)}</td></tr>`),10);

  // 聚合站
  bars($('#agByType'),ag.byType,(r)=>r.aggType,6);
  fill('ag',s.aggregatorList.map(x=>{
    let ls='';try{ls=(JSON.parse(x.listsSoftware||'[]')||[]).join(', ')}catch{ls=x.listsSoftware||''}
    const mk=x.hasSummary?' <span class="badge b-good" style="font-size:9px">摘要</span>':'';
    return `<tr data-canon="${esc(x.url||'')}"><td><span class="muted tri">▸</span> <b>${esc(x.domain||'')||dash}</b>${mk}</td><td><span class="badge b-pink">${esc(x.aggType||'?')}</span></td><td>${num(x.listedCount)}</td><td title="${esc(ls)}">${esc(ls)||dash}</td><td>${link(x.url)}</td><td class="muted">${time(x.updatedAt)}</td></tr>`;
  }),6);
  bindRowInteract('ag'); reapplyDetails('ag',expandedAg);
  // 重渲染后重放客户端过滤（搜索由按钮/Enter 触发，tick 重渲染不清过滤状态）。
  const qas=$('#q-as'), qag=$('#q-ag');
  if(qas&&qas.value.trim()) filterTable('as',qas.value);
  if(qag&&qag.value.trim()) filterTable('ag',qag.value);

  // 流水线
  bars($('#bySource'),s.frontierBySource,(r)=>r.source);
  bars($('#byClass'),ex.byClass,(r)=>r.pageClass,6);
  fill('runs',s.runs.map(x=>`<tr><td class="muted">${time(x.startedAt)}</td><td title="${esc(x.taskName||'')}">${esc(x.taskName||x.mode)}</td><td>${num(x.fetched)}</td><td>${num(x.ok)}</td><td>${num(x.keep)}</td><td>${pct(x.harvestRate)}</td><td>${num(x.asset)}</td><td>${num(x.discovery)}</td><td>${num(x.enqueued)}</td><td>${num(x.blocked)}</td><td class="muted">${dur(x.durationMs)}</td></tr>`),11);
}
let chartUid=0;
function chartSvg(title,pts,fmt,color,total){
  const w=360,h=110,pad=4;
  const vals=pts.map(p=>p.v), max=Math.max(1e-9,...vals), last=vals[vals.length-1]||0;
  const sx=(i)=>pad+(w-2*pad)*i/Math.max(1,pts.length-1);
  const sy=(v)=>h-pad-(h-2*pad)*v/max;
  const line=pts.map((p,i)=>(i?'L':'M')+sx(i).toFixed(1)+' '+sy(p.v).toFixed(1)).join(' ');
  const area=line+' L'+sx(pts.length-1).toFixed(1)+' '+(h-pad)+' L'+sx(0).toFixed(1)+' '+(h-pad)+' Z';
  const gid='cg'+(chartUid++);
  const hhmm=(t)=>{const d=new Date(t);return isNaN(d)?'':d.toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'})};
  const grid=[0.25,0.5,0.75].map(f=>'<line x1="'+pad+'" x2="'+(w-pad)+'" y1="'+(pad+(h-2*pad)*f).toFixed(1)+'" y2="'+(pad+(h-2*pad)*f).toFixed(1)+'" stroke="rgba(255,255,255,.05)" stroke-width="1"/>').join('');
  const dot=pts.length?'<circle cx="'+sx(pts.length-1).toFixed(1)+'" cy="'+sy(last).toFixed(1)+'" r="3" fill="'+color+'"/>':'';
  return '<div class="chart-card"><div class="ct"><span>'+esc(title)+' <span class="muted">· 本次共 '+fmt(total)+'</span></span><span class="cv" style="color:'+color+'">'+fmt(last)+'</span></div>'
    +'<svg viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none">'
    +'<defs><linearGradient id="'+gid+'" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="'+color+'" stop-opacity=".35"/><stop offset="100%" stop-color="'+color+'" stop-opacity="0"/></linearGradient></defs>'
    +grid
    +'<path d="'+area+'" fill="url(#'+gid+')"/>'
    +'<path d="'+line+'" fill="none" stroke="'+color+'" stroke-width="2" stroke-linejoin="round"/>'
    +dot
    +'</svg><div class="cx"><span>'+hhmm(pts[0]&&pts[0].t)+'</span><span>峰值 '+fmt(max)+'</span><span>'+hhmm(pts[pts.length-1]&&pts[pts.length-1].t)+'</span></div></div>';
}
async function loadCharts(){
  try{
    const r=await fetch('/api/timeseries?mode=run').then(x=>x.json());
    const P=r.points||[], T=r.totals||{};
    if(!r.runStartedAt||!P.length){$('#runbar').innerHTML='<span class="muted">暂无运行记录 —— 启动 pipeline 后这里显示本次抓取实时数据。</span>';$('#charts').innerHTML='';return}
    const st=new Date(r.runStartedAt), mins=Math.max(0,(Date.now()-st.getTime())/60000);
    const durTxt=mins<60?mins.toFixed(0)+' 分钟':(mins/60).toFixed(1)+' 小时';
    const active=(P[P.length-1].pages+P[P.length-1].candidates+(P.length>1?P[P.length-2].pages+P[P.length-2].candidates:0))>0;
    $('#runbar').innerHTML=
      '<span class="'+(active?'live':'muted')+'">'+(active?'运行中':'无近期活动')+'</span>'
      +'<span class="rk">启动于<b>'+st.toLocaleTimeString('zh-CN',{hour12:false})+'</b></span>'
      +'<span class="rk">已运行<b>'+durTxt+'</b></span>'
      +'<span class="rk">已抓页面<b>'+num(T.pages)+'</b></span>'
      +'<span class="rk">Keep<b>'+num(T.keep)+'</b></span>'
      +'<span class="rk">已抽取<b>'+num(T.extractions)+'</b></span>'
      +'<span class="rk">实体<b>'+num(T.entities)+'</b></span>'
      +'<span class="rk">新候选<b>'+num(T.candidates)+'</b></span>'
      +'<span class="rk">本次花费<b>$'+Number(T.llmUsd||0).toFixed(2)+'</b></span>'
      +'<span class="rk">Serper<b>'+num(T.serperCalls)+'</b></span>'
      +'<span class="rk">Frontier 待抓<b>'+num((P[P.length-1].frontierQueued)||0)+'</b></span>'
      +'<span class="muted" style="margin-left:auto">每 '+r.bucketMinutes+' 分钟采样 · 30s 刷新</span>';
    const cnt=(v)=>num(Math.round(v)), usd=(v)=>'$'+Number(v).toFixed(3);
    const defs=[
      ['抓取页面',(p)=>p.pages,cnt,'#5e9dff'],
      ['Keep 页面',(p)=>p.keep,cnt,'#3fd08a'],
      ['抽取完成',(p)=>p.extractions,cnt,'#b18cff'],
      ['实体新建/更新',(p)=>p.entities,cnt,'#f5b545'],
      ['新候选 URL',(p)=>p.candidates,cnt,'#4dd0e1'],
      ['LLM 花费',(p)=>p.llmUsd,usd,'#ff6b6b'],
      ['Serper 调用',(p)=>p.serperCalls,cnt,'#ff8fd0'],
    ];
    chartUid=0;
    let html=defs.map(([t,f,fm,c])=>chartSvg(t,P.map(x=>({t:x.t,v:f(x)||0})),fm,c,P.reduce((a,x)=>a+(f(x)||0),0))).join('');
    // frontier 待抓是存量曲线，标题显当前值而非累计
    html+=chartSvg('Frontier 待抓队列',P.map(x=>({t:x.t,v:x.frontierQueued||0})),cnt,'#9aa7ff',(P[P.length-1].frontierQueued)||0).replace('· 本次共','· 当前');
    $('#charts').innerHTML=html;
  }catch(e){/* 下个周期重试 */}
}
// ===== 本轮产出报告 =====
const repDur=function(ms){ms=ms||0;const s=ms/1000;if(s<60)return s.toFixed(0)+' 秒';if(s<3600)return (s/60).toFixed(1)+' 分钟';return (s/3600).toFixed(2)+' 小时'};
async function loadRunOptions(){
  try{
    const r=await fetch('/api/pipeline-runs?limit=50').then(function(x){return x.json()});
    const runs=r.runs||[];
    const sel=$('#rep-run'); if(!sel) return;
    const cur=sel.value;
    sel.innerHTML=runs.map(function(x,i){
      const t=x.startedAt?String(x.startedAt).replace('T',' ').slice(0,16):'?';
      const lab=(i===0?'最近一轮 · ':'')+t+(x.status&&x.status!=='done'?' ('+x.status+')':'');
      return '<option value="'+esc(x.runId)+'">'+esc(lab)+'</option>';
    }).join('');
    if(cur&&runs.some(function(x){return x.runId===cur})) sel.value=cur;
  }catch(e){}
}
async function loadReport(){
  const sel=$('#rep-run'); const run=(sel&&sel.value)||'latest';
  const live=($('#rep-live')&&$('#rep-live').checked)?'1':'';
  const qs='run='+encodeURIComponent(run)+(live?'&live=1':'');
  const dl=$('#rep-dl'); if(dl) dl.href='/api/run-report.md?'+qs;
  try{
    const d=await fetch('/api/run-report?'+qs).then(function(x){return x.json()});
    if(!d.report){ $('#report').innerHTML='<div class="empty">'+esc(d.hint||'还没有运行记录 —— 跑一次 pipeline 后这里会出现本轮产出报告。')+'</div>'; return; }
    renderReport(d.report);
  }catch(e){ $('#report').innerHTML='<div class="empty">报告加载失败，下个周期重试…</div>'; }
}
function renderReport(r){
  if(!r){ $('#report').innerHTML='<div class="empty">暂无报告</div>'; return; }
  const c=r.crawl||{}, ex=r.extraction||{}, en=r.entities||{}, cost=r.cost||{}, kw=r.keywords||{}, cand=r.candidates||{};
  const t=function(s){return s?String(s).replace('T',' ').slice(0,19):'进行中'};
  const badge=r.status==='failed'?'b-bad':(r.status==='running'?'b-warn':'b-good');
  const src=r.source==='snapshot'?'跑完快照':'按时间窗现算';
  const focus=(ex.byPrimaryDomain||[]).filter(function(x){return x.k!=='(未判定)'});
  const domSum=focus.reduce(function(a,x){return a+x.count},0);
  const topDom=focus[0];
  const meta='<div class="note" style="margin:0 4px 12px">运行 <b>'+esc(r.runId)+'</b>\u2002·\u2002<span class="badge '+badge+'">'+esc(r.status)+'</span>\u2002·\u2002'
    +t(r.startedAt)+' → '+t(r.finishedAt)+'（历时 '+repDur(r.durationMs)+'）\u2002·\u2002'+src+' · 刷新于 '+time(r.generatedAt)
    +(r.note?'<br>启动参数：'+esc(r.note):'')
    +(r.error?'<br><span class="bad">错误：'+esc(r.error)+'</span>':'')+'</div>';
  const concl='<div class="card" style="margin:0 4px 14px">本轮抓取 <b>'+num(c.fetched)+'</b> 页（可达 '+pct(c.reachRate)+'），抽取 <b>'+num(ex.done)
    +'</b> 页，实体新建/更新 <b>'+num(en.touched)+'</b> 个，新增资产 '+num(r.assets)+'、聚合站 '+num(r.aggregators)
    +'，花费 <b>$'+Number(cost.llmUsd||0).toFixed(2)+'</b> + Serper '+num(cost.serperCalls)+' 次。'
    +((topDom&&domSum)?'抽取内容最集中于 <b>'+esc(topDom.k)+'</b>（'+num(topDom.count)+' 页，占已判定 '+pct(topDom.count/domSum)+'）。':'')+'</div>';
  const kpis='<div class="grid kpis" style="margin:0 4px">'+[
    kpi('抓取页',num(c.fetched),'accent','ok '+num(c.ok)+' · keep '+num(c.keep)),
    kpi('可达率',pct(c.reachRate),(c.reachRate>=0.6?'good':'warn'),'可达 '+num(c.reachable)+' 站点 '+num(c.domains)),
    kpi('抽取页',num(ex.done),'purple','相关 '+num(ex.relevantAbove)+' · 低相关 '+num(ex.relevantBelow)),
    kpi('实体新建/更新',num(en.touched),'','均相关度 '+(ex.avgRelevance||0)),
    kpi('新增资产',num(r.assets),'good','聚合站 '+num(r.aggregators)),
    kpi('新候选 URL',num(cand.created),'','入队 '+num(cand.enqueued)),
    kpi('LLM 花费','$'+Number(cost.llmUsd||0).toFixed(2),'','调用 '+num(cost.llmCalls)),
    kpi('Serper',num(cost.serperCalls),'pink','关键词 +'+num(kw.created)),
  ].join('')+'</div>';
  const domTable=(r.domains||[]).filter(function(d){return d.total>0}).map(function(d){
    const hot=d.added>0;
    return '<tr'+(hot?'':' style="opacity:.5"')+'><td>'+(d.parentId?'<span class="muted">↳ </span>':'')+'<b>'+esc(d.nameZh)+'</b></td>'
      +'<td class="muted">'+esc(d.domainId)+'</td>'
      +'<td'+(hot?' style="color:var(--good);font-weight:700"':' class="muted"')+'>'+(hot?'+'+num(d.added):'0')+'</td>'
      +'<td>'+num(d.total)+'</td></tr>';
  }).join('');
  const topDomTable=(r.topDomains||[]).map(function(x){return '<tr><td title="'+esc(x.domain)+'">'+esc(x.domain)+'</td><td>'+num(x.fetched)+'</td><td>'+num(x.ok)+'</td></tr>'}).join('');
  const html=meta+concl+kpis
    +'<div class="section-title">各领域本轮新增实体（这轮到底给每个方向长了多少）</div>'
    +'<div class="tbl-wrap" style="max-height:360px"><table><thead><tr><th>领域</th><th>slug</th><th>本轮新增</th><th>累计</th></tr></thead><tbody>'+(domTable||'<tr><td colspan="4" class="empty">本轮无领域新增</td></tr>')+'</tbody></table></div>'
    +'<div class="cols" style="margin-top:14px">'
    +'<div class="card"><div class="section-title" style="margin:0 0 10px">抽取页主领域分布（看主题有没有跑偏）</div><div class="bars" id="rep-byDomain"></div></div>'
    +'<div class="card"><div class="section-title" style="margin:0 0 10px">实体类型</div><div class="bars" id="rep-byKind"></div></div>'
    +'</div>'
    +'<div class="cols" style="margin-top:14px">'
    +'<div class="card"><div class="section-title" style="margin:0 0 10px">抽取页面分类 (page_class)</div><div class="bars" id="rep-byClass"></div></div>'
    +'<div class="card"><div class="section-title" style="margin:0 0 10px">失败/跳过原因</div><div class="bars" id="rep-topSkip"></div></div>'
    +'</div>'
    +'<div class="section-title">抓取最多的站点 TOP20</div>'
    +'<div class="tbl-wrap" style="max-height:360px"><table><thead><tr><th>站点</th><th>抓取</th><th>ok</th></tr></thead><tbody>'+(topDomTable||'<tr><td colspan="3" class="empty">暂无</td></tr>')+'</tbody></table></div>';
  $('#report').innerHTML=html;
  bars($('#rep-byDomain'),(ex.byPrimaryDomain||[]).map(function(x){return{k:x.k,count:x.count}}),function(r){return r.k},8);
  bars($('#rep-byKind'),(en.byKind||[]).map(function(x){return{k:x.k,count:x.count}}),function(r){return r.k},8);
  bars($('#rep-byClass'),(ex.byClass||[]).map(function(x){return{k:x.k,count:x.count}}),function(r){return r.k},8);
  bars($('#rep-topSkip'),(r.topSkip||[]).map(function(x){return{k:x.k,count:x.count}}),function(r){return r.k},8);
}

tick(); loadPage('sw'); loadPage('pr'); loadPage('hw'); loadCharts(); loadRunOptions(); loadReport();
setInterval(tick, 5000);
setInterval(loadCharts, 30000);
setInterval(function(){ loadRunOptions(); loadReport(); }, 30000);
