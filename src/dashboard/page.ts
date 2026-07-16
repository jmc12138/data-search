/** 看板前端：单文件 HTML（内联，随进程返回，无需构建期拷贝）。轮询 /api/snapshot 刷新。 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>data-search · 发现引擎看板</title>
<style>
  :root{
    --bg:#0b0f17; --panel:#141a26; --panel2:#1b2231; --line:#26304a;
    --fg:#e6edf6; --muted:#8b97ad; --accent:#5e9dff; --good:#3fd08a;
    --warn:#f5b545; --bad:#ff6b6b; --purple:#b18cff; --pink:#ff8fc7;
    --radius:14px; --shadow:0 1px 0 rgba(255,255,255,.03),0 8px 24px rgba(0,0,0,.35);
  }
  *{box-sizing:border-box}
  body{margin:0;background:radial-gradient(1200px 600px at 80% -10%,#16203a 0,transparent 60%),var(--bg);
       color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;}
  a{color:var(--accent);text-decoration:none}
  header{display:flex;align-items:center;justify-content:space-between;padding:18px 26px;
         border-bottom:1px solid var(--line);position:sticky;top:0;background:rgba(11,15,23,.82);backdrop-filter:blur(8px);z-index:5}
  header h1{font-size:16px;margin:0;font-weight:650;letter-spacing:.3px}
  header h1 .dot{color:var(--accent)}
  .meta{display:flex;gap:16px;align-items:center;color:var(--muted);font-size:12px}
  .pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--line);border-radius:999px}
  .pill .live{width:8px;height:8px;border-radius:50%;background:var(--good);box-shadow:0 0 0 0 rgba(63,208,138,.6);animation:pulse 2s infinite}
  @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(63,208,138,.5)}70%{box-shadow:0 0 0 8px rgba(63,208,138,0)}100%{box-shadow:0 0 0 0 rgba(63,208,138,0)}}
  main{padding:22px 26px 60px;max-width:1400px;margin:0 auto}
  .section-title{font-size:12px;text-transform:uppercase;letter-spacing:1.4px;color:var(--muted);margin:26px 4px 12px}
  .grid{display:grid;gap:14px}
  .kpis{grid-template-columns:repeat(auto-fill,minmax(165px,1fr))}
  .card{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);
        border-radius:var(--radius);padding:16px 18px;box-shadow:var(--shadow)}
  .kpi .label{color:var(--muted);font-size:12px;margin-bottom:6px}
  .kpi .value{font-size:28px;font-weight:680;letter-spacing:.5px}
  .kpi .sub{color:var(--muted);font-size:11px;margin-top:4px}
  .kpi .value.good{color:var(--good)} .kpi .value.warn{color:var(--warn)} .kpi .value.bad{color:var(--bad)}
  .kpi .value.accent{color:var(--accent)} .kpi .value.purple{color:var(--purple)}
  /* pipeline */
  .flow{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
  .stage{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);border-radius:var(--radius);padding:16px;position:relative}
  .stage h3{margin:0 0 4px;font-size:13px}
  .stage .tag{font-size:11px;color:var(--muted)}
  .stage .nums{display:flex;gap:14px;margin-top:12px;flex-wrap:wrap}
  .stage .n{display:flex;flex-direction:column}
  .stage .n b{font-size:20px;font-weight:680}
  .stage .n span{font-size:11px;color:var(--muted)}
  .stage:not(:last-child)::after{content:"→";position:absolute;right:-11px;top:50%;transform:translateY(-50%);color:var(--line);font-size:18px;z-index:2}
  .bars{display:flex;flex-direction:column;gap:8px;margin-top:6px}
  .bar{display:grid;grid-template-columns:92px 1fr 46px;gap:10px;align-items:center;font-size:12px}
  .bar .track{height:8px;background:#0e1420;border-radius:6px;overflow:hidden}
  .bar .fill{height:100%;background:linear-gradient(90deg,var(--accent),var(--purple));border-radius:6px}
  .bar .k{color:var(--muted)} .bar .v{text-align:right;color:var(--fg)}
  .two{grid-template-columns:1.3fr 1fr}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px}
  th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.6px;position:sticky;top:0;background:var(--panel)}
  tr:hover td{background:rgba(94,157,255,.05)}
  .badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid var(--line)}
  .b-asset{color:var(--good);border-color:rgba(63,208,138,.4)}
  .b-disc{color:var(--accent);border-color:rgba(94,157,255,.4)}
  .b-search{color:var(--purple);border-color:rgba(177,140,255,.4)}
  .b-related{color:var(--pink);border-color:rgba(255,143,199,.4)}
  .b-ok{color:var(--good)} .b-pending{color:var(--warn)} .b-rejected{color:var(--bad)} .b-enqueued{color:var(--accent)}
  .tbl-wrap{max-height:420px;overflow:auto;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel)}
  .muted{color:var(--muted)}
  .empty{padding:30px;text-align:center;color:var(--muted)}
  @media(max-width:1000px){.flow{grid-template-columns:1fr 1fr}.two{grid-template-columns:1fr}.stage:nth-child(2)::after{display:none}}
</style>
</head>
<body>
<header>
  <h1><span class="dot">◆</span> data-search · 发现引擎看板</h1>
  <div class="meta">
    <span class="pill"><span class="live"></span> 实时轮询 <b id="interval">3s</b></span>
    <span id="db" class="muted"></span>
    <span id="ts" class="muted"></span>
  </div>
</header>
<main>
  <div class="section-title">总览</div>
  <div class="grid kpis" id="kpis"></div>

  <div class="section-title">四线流水线（SQLite 为共享总线）</div>
  <div class="flow" id="flow"></div>

  <div class="section-title">分布</div>
  <div class="grid two">
    <div class="card"><div class="section-title" style="margin:0 0 10px">Frontier 来源</div><div class="bars" id="bySource"></div></div>
    <div class="card"><div class="section-title" style="margin:0 0 10px">实体类别</div><div class="bars" id="byKind"></div></div>
  </div>

  <div class="section-title">最近页面</div>
  <div class="tbl-wrap"><table id="pages"><thead><tr>
    <th>URL</th><th>域名</th><th>分类</th><th>来源</th><th>抽取</th><th>时间</th>
  </tr></thead><tbody></tbody></table></div>

  <div class="section-title">候选 URL（来源溯源）</div>
  <div class="tbl-wrap"><table id="cands"><thead><tr>
    <th>URL</th><th>类型</th><th>来源</th><th>状态</th><th>分数</th><th>时间</th>
  </tr></thead><tbody></tbody></table></div>

  <div class="section-title">最近实体</div>
  <div class="tbl-wrap"><table id="ents"><thead><tr>
    <th>规范名</th><th>类别</th><th>层</th><th>提及</th><th>实例</th><th>复核</th><th>更新</th>
  </tr></thead><tbody></tbody></table></div>

  <div class="section-title">抓取运行历史</div>
  <div class="tbl-wrap"><table id="runs"><thead><tr>
    <th>开始</th><th>模式</th><th>抓取</th><th>OK</th><th>Keep</th><th>Harvest</th><th>资产</th><th>发现</th><th>入队</th><th>拦截</th><th>耗时</th>
  </tr></thead><tbody></tbody></table></div>
</main>
<script>
const $=(s)=>document.querySelector(s);
const esc=(s)=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const num=(n)=>Number(n||0).toLocaleString();
const pct=(n)=>((n||0)*100).toFixed(1)+'%';
const short=(u)=>{try{const x=new URL(u);return x.host+x.pathname.slice(0,40)}catch{return u}};
const time=(t)=>{if(!t)return '-';const d=new Date(t);return isNaN(d)?esc(t):d.toLocaleString('zh-CN',{hour12:false})};
const dur=(ms)=>{ms=ms||0;if(ms<1000)return ms+'ms';const s=ms/1000;if(s<60)return s.toFixed(1)+'s';return (s/60).toFixed(1)+'m'};

function kpi(label,value,cls,sub){return \`<div class="card kpi"><div class="label">\${label}</div><div class="value \${cls||''}">\${value}</div><div class="sub">\${sub||''}</div></div>\`}

function bars(el,rows,fmt){
  const max=Math.max(1,...rows.map(r=>r.count));
  el.innerHTML = rows.length? rows.map(r=>\`<div class="bar"><span class="k">\${esc(fmt?fmt(r):r.source||r.kind)}</span><span class="track"><span class="fill" style="width:\${(r.count/max*100).toFixed(1)}%"></span></span><span class="v">\${num(r.count)}</span></div>\`).join(''):'<div class="empty">暂无数据</div>';
}

function classifyBadge(p){
  const b=[];
  if(p.isAsset)b.push('<span class="badge b-asset">资产</span>');
  if(p.isDiscovery)b.push('<span class="badge b-disc">发现</span>');
  if(p.role)b.push('<span class="badge">'+esc(p.role)+'</span>');
  return b.join(' ')||'<span class="muted">-</span>';
}
const kindBadge=(k)=>\`<span class="badge b-\${k}">\${k==='search'?'搜索':'外链'}</span>\`;
const statBadge=(s)=>\`<span class="badge b-\${s}">\${({pending:'待处理',enqueued:'已入队',rejected:'淘汰',done:'完成',skipped:'跳过'})[s]||esc(s)}</span>\`;

function fill(id,rows,cols){
  const tb=$('#'+id+' tbody');
  if(!rows.length){tb.innerHTML=\`<tr><td colspan="\${cols}" class="empty">暂无数据</td></tr>\`;return}
  tb.innerHTML=rows.join('');
}

async function tick(){
  let s;
  try{ s=await (await fetch('/api/snapshot')).json(); }
  catch(e){ $('#ts').textContent='连接失败，重试中…'; return; }
  $('#ts').textContent='更新于 '+time(s.generatedAt);
  const f=s.frontier,p=s.pages,k=s.keywords,c=s.candidates,e=s.entities;
  $('#kpis').innerHTML=[
    kpi('已抓页面',num(p.total),'accent',\`OK \${num(p.ok)} · Keep \${num(p.keep)}\`),
    kpi('Frontier 待抓',num(f.queued),f.queued?'warn':'', \`抓取中 \${num(f.fetching)} · 完成 \${num(f.done)}\`),
    kpi('待抽取积压',num(p.extractionBacklog),p.extractionBacklog?'warn':'good','keep 页未抽'),
    kpi('待搜关键词',num(k.pending),k.pending?'purple':'',\`完成 \${num(k.done)}\`),
    kpi('候选 URL',num(c.pending),c.pending?'accent':'',\`入队 \${num(c.enqueued)} · 淘汰 \${num(c.rejected)}\`),
    kpi('实体注册表',num(e.total),'good',\`实例 \${num(e.instances)} · 待复核 \${num(e.needsReview)}\`),
  ].join('');

  $('#flow').innerHTML=[
    \`<div class="stage"><h3>① 抓取</h3><div class="tag">focus-crawl · 消费 frontier</div><div class="nums">
       <div class="n"><b>\${num(f.queued)}</b><span>待抓</span></div>
       <div class="n"><b>\${num(f.fetching)}</b><span>抓取中</span></div>
       <div class="n"><b>\${num(f.done)}</b><span>完成</span></div></div></div>\`,
    \`<div class="stage"><h3>② Flash 抽取</h3><div class="tag">extract · keep 页→实体/related</div><div class="nums">
       <div class="n"><b>\${num(p.extractionBacklog)}</b><span>待抽</span></div>
       <div class="n"><b>\${num(e.total)}</b><span>实体</span></div>
       <div class="n"><b>\${num(e.instances)}</b><span>实例</span></div></div></div>\`,
    \`<div class="stage"><h3>③ 搜索扩展</h3><div class="tag">search-expand · 关键词→Serper</div><div class="nums">
       <div class="n"><b>\${num(k.pending)}</b><span>待搜</span></div>
       <div class="n"><b>\${num(k.done)}</b><span>已搜</span></div></div></div>\`,
    \`<div class="stage"><h3>④ 打分入队</h3><div class="tag">score-candidates · 候选→frontier</div><div class="nums">
       <div class="n"><b>\${num(c.pending)}</b><span>待打分</span></div>
       <div class="n"><b>\${num(c.enqueued)}</b><span>入队</span></div>
       <div class="n"><b>\${num(c.rejected)}</b><span>淘汰</span></div></div></div>\`,
  ].join('');

  bars($('#bySource'),s.frontierBySource,(r)=>r.source);
  bars($('#byKind'),e.byKind,(r)=>r.kind);

  fill('pages',s.recentPages.map(x=>\`<tr><td title="\${esc(x.url)}">\${esc(short(x.url))}</td><td>\${esc(x.domain||'-')}</td><td>\${classifyBadge(x)}</td><td>\${x.source?esc(x.source):'<span class=muted>-</span>'}</td><td>\${x.extracted?'<span class="badge b-ok">已抽</span>':'<span class="muted">-</span>'}</td><td class="muted">\${time(x.fetchedAt)}</td></tr>\`),6);
  fill('cands',s.recentCandidates.map(x=>\`<tr><td title="\${esc(x.url)}">\${esc(short(x.url))}</td><td>\${kindBadge(x.kind)}</td><td class="muted" title="\${esc(x.origin)}">\${esc((x.origin||'').slice(0,28)||'-')}</td><td>\${statBadge(x.status)}</td><td>\${x.score==null?'-':x.score.toFixed(2)}</td><td class="muted">\${time(x.createdAt)}</td></tr>\`),6);
  fill('ents',s.recentEntities.map(x=>\`<tr><td>\${esc(x.canonical)}</td><td><span class="badge">\${esc(x.kind)}</span></td><td>\${esc(x.layer||'-')}</td><td>\${num(x.mentionCount)}</td><td>\${num(x.instanceCount)}</td><td>\${x.needsReview?'<span class="badge b-pending">待复核</span>':'-'}</td><td class="muted">\${time(x.updatedAt)}</td></tr>\`),7);
  fill('runs',s.runs.map(x=>\`<tr><td class="muted">\${time(x.startedAt)}</td><td>\${esc(x.mode)}</td><td>\${num(x.fetched)}</td><td>\${num(x.ok)}</td><td>\${num(x.keep)}</td><td>\${pct(x.harvestRate)}</td><td>\${num(x.asset)}</td><td>\${num(x.discovery)}</td><td>\${num(x.enqueued)}</td><td>\${num(x.blocked)}</td><td class="muted">\${dur(x.durationMs)}</td></tr>\`),11);
}
tick();
setInterval(tick, 3000);
</script>
</body>
</html>`;
