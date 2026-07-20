/** 看板前端：单文件 HTML（内联，随进程返回，无需构建期拷贝）。轮询 /api/snapshot 刷新。
 *  四项导航：软件(代码) / 协议 / 资产(可达实例) / 聚合站。 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>data-search · SDR 资产发现看板</title>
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
  a:hover{text-decoration:underline}
  header{display:flex;align-items:center;justify-content:space-between;padding:16px 26px;
         border-bottom:1px solid var(--line);position:sticky;top:0;background:rgba(11,15,23,.9);backdrop-filter:blur(8px);z-index:5}
  header h1{font-size:16px;margin:0;font-weight:650;letter-spacing:.3px}
  header h1 .dot{color:var(--accent)}
  .meta{display:flex;gap:16px;align-items:center;color:var(--muted);font-size:12px}
  .pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--line);border-radius:999px}
  .pill .live{width:8px;height:8px;border-radius:50%;background:var(--good);animation:pulse 2s infinite}
  @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(63,208,138,.5)}70%{box-shadow:0 0 0 8px rgba(63,208,138,0)}100%{box-shadow:0 0 0 0 rgba(63,208,138,0)}}
  main{padding:20px 26px 60px;max-width:1400px;margin:0 auto}
  .section-title{font-size:12px;text-transform:uppercase;letter-spacing:1.4px;color:var(--muted);margin:26px 4px 12px;display:flex;align-items:center;gap:8px}
  .section-title .cnt{color:var(--fg);font-weight:600;text-transform:none;letter-spacing:0}
  .grid{display:grid;gap:14px}
  .kpis{grid-template-columns:repeat(auto-fill,minmax(150px,1fr))}
  .card{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);
        border-radius:var(--radius);padding:16px 18px;box-shadow:var(--shadow)}
  .kpi .label{color:var(--muted);font-size:12px;margin-bottom:6px}
  .kpi .value{font-size:26px;font-weight:680;letter-spacing:.5px}
  .kpi .sub{color:var(--muted);font-size:11px;margin-top:4px}
  .kpi .value.good{color:var(--good)} .kpi .value.warn{color:var(--warn)} .kpi .value.bad{color:var(--bad)}
  .kpi .value.accent{color:var(--accent)} .kpi .value.purple{color:var(--purple)} .kpi .value.pink{color:var(--pink)}
  /* tabs */
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:8px 4px 4px}
  .tab{padding:8px 16px;border:1px solid var(--line);border-radius:999px;cursor:pointer;color:var(--muted);background:var(--panel);font-size:13px;user-select:none}
  .tab.active{color:var(--fg);border-color:var(--accent);background:rgba(94,157,255,.12)}
  .tab b{color:var(--fg)}
  .view{display:none} .view.active{display:block}
  .bars{display:flex;flex-direction:column;gap:8px;margin-top:6px}
  .bar{display:grid;grid-template-columns:120px 1fr 46px;gap:10px;align-items:center;font-size:12px}
  .bar .track{height:8px;background:#0e1420;border-radius:6px;overflow:hidden}
  .bar .fill{display:block;min-width:2px;height:100%;background:linear-gradient(90deg,var(--accent),var(--purple));border-radius:6px}
  .bar .k{color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .bar .v{text-align:right;color:var(--fg)}
  .bar.bar-hidden{display:none} .bars.bars-open .bar.bar-hidden{display:grid}
  .bar-toggle{margin-top:2px;font-size:11px;color:var(--accent);cursor:pointer;user-select:none;width:max-content}
  .bar-toggle:hover{text-decoration:underline}
  .cols{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  table{width:100%;min-width:max-content;border-collapse:collapse;font-size:12.5px}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:420px}
  th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.6px;position:sticky;top:0;background:var(--panel);cursor:pointer;z-index:1}
  tr:hover td{background:rgba(94,157,255,.05)}
  .badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid var(--line);color:var(--muted)}
  .b-good{color:var(--good);border-color:rgba(63,208,138,.4)}
  .b-warn{color:var(--warn);border-color:rgba(245,181,69,.4)}
  .b-bad{color:var(--bad);border-color:rgba(255,107,107,.4)}
  .b-accent{color:var(--accent);border-color:rgba(94,157,255,.4)}
  .b-purple{color:var(--purple);border-color:rgba(177,140,255,.4)}
  .tbl-wrap{max-height:560px;overflow:auto;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel)}
  .muted{color:var(--muted)}
  .empty{padding:30px;text-align:center;color:var(--muted)}
  .note{font-size:12px;color:var(--muted);margin:0 4px 10px;line-height:1.6}
  .note b{color:var(--warn)}
  .toolbar{display:flex;gap:10px;margin:0 4px 10px;flex-wrap:wrap;align-items:center}
  .toolbar input{background:var(--panel);border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:7px 12px;font-size:13px;min-width:220px}
  .dl{margin-left:auto;padding:7px 14px;border:1px solid var(--accent);border-radius:8px;background:rgba(94,157,255,.12);color:var(--accent);font-size:13px;cursor:pointer;user-select:none;text-decoration:none}
  .dl:hover{background:rgba(94,157,255,.22);text-decoration:none}
  .pager{display:inline-flex;gap:8px;align-items:center;font-size:12px;color:var(--muted)}
  .pg-btn{background:var(--panel);border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:6px 12px;font-size:12px;cursor:pointer}
  .pg-btn:hover{border-color:var(--accent);color:var(--accent)}
  .pg-btn:disabled{opacity:.4;cursor:not-allowed}
  /* 顶部大导航（看板/搜索/爬取/GitHub） */
  .topnav{display:flex;gap:6px;padding:10px 26px 0;max-width:1400px;margin:0 auto;flex-wrap:wrap}
  .nav-btn{padding:9px 20px;border:1px solid var(--line);border-bottom:none;border-radius:12px 12px 0 0;cursor:pointer;color:var(--muted);background:var(--panel);font-size:14px;font-weight:600;user-select:none}
  .nav-btn.active{color:var(--fg);border-color:var(--accent);background:linear-gradient(180deg,rgba(94,157,255,.18),var(--panel2))}
  .page{display:none} .page.active{display:block}
  /* 搜索/爬取/github 通用控件 */
  .qbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:6px 4px 14px}
  .qbar textarea,.qbar input[type=text]{flex:1;min-width:280px;background:var(--panel);border:1px solid var(--line);border-radius:10px;color:var(--fg);padding:10px 14px;font:14px/1.5 inherit;resize:vertical}
  .seg{display:inline-flex;border:1px solid var(--line);border-radius:10px;overflow:hidden}
  .seg button{background:var(--panel);color:var(--muted);border:none;padding:9px 14px;cursor:pointer;font-size:13px}
  .seg button.active{background:rgba(94,157,255,.16);color:var(--fg)}
  .btn{padding:10px 18px;border:1px solid var(--accent);border-radius:10px;background:rgba(94,157,255,.14);color:var(--accent);font-size:14px;font-weight:600;cursor:pointer}
  .btn:hover{background:rgba(94,157,255,.24)} .btn:disabled{opacity:.5;cursor:not-allowed}
  .btn.ghost{border-color:var(--line);color:var(--muted);background:var(--panel)}
  select.sel{background:var(--panel);border:1px solid var(--line);border-radius:10px;color:var(--fg);padding:9px 12px;font-size:13px}
  .hit{border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin-bottom:10px;background:var(--panel)}
  .hit .h-top{display:flex;justify-content:space-between;gap:10px;align-items:baseline}
  .hit .h-title{font-weight:650;font-size:14px}
  .hit .h-body{color:var(--muted);font-size:13px;margin-top:5px;line-height:1.6}
  .hit .h-url{font-size:12px;margin-top:6px}
  .kindtag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
  .score{font-size:12px;color:var(--good);white-space:nowrap}
  .answer{border:1px solid rgba(94,157,255,.4);background:rgba(94,157,255,.07);border-radius:12px;padding:16px 18px;margin-bottom:14px;white-space:pre-wrap;line-height:1.7}
  .chips{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 10px}
  .chip{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);color:var(--muted);background:var(--panel)}
  .log{background:#0a0e16;border:1px solid var(--line);border-radius:10px;padding:12px 14px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#9fb0c8;max-height:340px;overflow:auto;white-space:pre-wrap}
  .status-line{display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin:0 4px 12px;color:var(--muted);font-size:13px}
  .stepbar{display:flex;gap:0;margin:6px 4px 14px;border:1px solid var(--line);border-radius:10px;overflow:hidden}
  .step{flex:1;text-align:center;padding:8px 4px;font-size:12px;color:var(--muted);background:var(--panel);border-right:1px solid var(--line)}
  .step:last-child{border-right:none}
  .step.done{color:var(--good);background:rgba(63,208,138,.1)} .step.cur{color:var(--fg);background:rgba(94,157,255,.16)}
  /* 爬取进度条 */
  #c-progress{margin:0 4px 14px;display:flex;flex-direction:column;gap:10px}
  .pbar-row{display:grid;grid-template-columns:96px 1fr auto;gap:12px;align-items:center;font-size:12.5px}
  .pbar-lab{color:var(--muted);white-space:nowrap}
  .pbar{height:12px;background:#0e1420;border:1px solid var(--line);border-radius:8px;overflow:hidden}
  .pbar-fill{display:block;height:100%;width:0;border-radius:8px;background:linear-gradient(90deg,var(--accent),var(--purple));transition:width .5s ease}
  .pbar-fill.alt{background:linear-gradient(90deg,var(--good),var(--accent))}
  .pbar-fill.indet{width:35%!important;animation:indet 1.3s infinite ease-in-out}
  @keyframes indet{0%{margin-left:-35%}100%{margin-left:100%}}
  .pbar-num{color:var(--fg);white-space:nowrap;font-variant-numeric:tabular-nums;min-width:118px;text-align:right}
  /* 三区搜索 */
  .srch-sec{margin:14px 0}
  .srch-sec .sec-h{font-size:12px;text-transform:uppercase;letter-spacing:1px;color:var(--muted);margin:0 2px 8px;display:flex;gap:8px;align-items:center}
  .srch-sec .sec-h .cnt{color:var(--accent);font-weight:600}
  .srch-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  @media(max-width:1100px){.srch-grid{grid-template-columns:1fr}}
  /* 内嵌摘要：展开行 + 卡片 */
  tr[data-canon]{cursor:pointer}
  tr.detail-row td{background:#0a0e16 !important;white-space:normal;max-width:none;padding:12px 16px}
  /* dwrap 用 contain:inline-size 让展开行内容不参与列宽计算，展开/收起时列位置不动 */
  tr.detail-row td .dwrap{contain:inline-size;animation:dfade .18s ease}
  @keyframes dfade{from{opacity:0}to{opacity:1}}
  .tri{display:inline-block;transition:transform .18s ease}
  tr.open .tri{transform:rotate(90deg)}
  .gh-one{margin-bottom:6px;color:var(--fg)}
  .gh-sum{line-height:1.7;color:var(--fg)}
  .gh-meta{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
  .gh-hint{color:var(--muted);font-size:11px;margin-left:10px}
  .modal{position:fixed;inset:0;background:rgba(0,0,0,.6);display:none;align-items:center;justify-content:center;z-index:50}
  .modal.show{display:flex}
  .modal-card{position:relative;background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--accent);border-radius:16px;padding:22px 26px;max-width:640px;width:92%;max-height:82vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.55)}
  .modal-x{position:absolute;top:12px;right:14px;background:none;border:none;color:var(--muted);font-size:22px;cursor:pointer;line-height:1}
  .modal-card h3{margin:0 6px 12px 0;font-size:18px}
  .modal-card .kv{display:grid;grid-template-columns:96px 1fr;gap:6px 12px;font-size:13px;margin-top:10px}
  .modal-card .kv .kk{color:var(--muted)}
  .modal-card .msum{line-height:1.8;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
  @media(max-width:1000px){.cols{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
  <h1><span class="dot">◆</span> data-search · SDR 资产发现看板</h1>
  <div class="meta">
    <span class="pill"><span class="live"></span> 实时 <b id="interval">5s</b></span>
    <span id="db" class="muted"></span>
    <span id="ts" class="muted"></span>
  </div>
</header>
<div class="topnav" id="topnav">
  <div class="nav-btn active" data-page="dashboard">看板</div>
  <div class="nav-btn" data-page="search">搜索</div>
</div>
<main>
<section class="page active" id="page-dashboard">
  <div class="section-title">总览</div>
  <div class="grid kpis" id="kpis"></div>

  <div class="tabs" id="tabs">
    <div class="tab active" data-view="software">软件/代码 <b id="tab-sw">0</b></div>
    <div class="tab" data-view="protocol">协议 <b id="tab-pr">0</b></div>
    <div class="tab" data-view="hardware">硬件/设备 <b id="tab-hw">0</b></div>
    <div class="tab" data-view="asset">资产（可达实例）<b id="tab-as">0</b></div>
    <div class="tab" data-view="aggregator">聚合站 <b id="tab-ag">0</b></div>
    <div class="tab" data-view="domain">领域分布 <b id="tab-dm">0</b></div>
    <div class="tab" data-view="pipeline">流水线/抽取</div>
  </div>

  <!-- 软件 -->
  <div class="view active" id="view-software">
    <div class="cols">
      <div class="card"><div class="section-title" style="margin:0 0 10px">按类别</div><div class="bars" id="swByCat"></div></div>
      <div class="card"><div class="section-title" style="margin:0 0 10px">元数据覆盖</div><div class="bars" id="swMeta"></div></div>
    </div>
    <p class="note">单击软件行展开 <b>GitHub / flash 摘要</b>，双击弹出详情卡片。摘要在<b>爬取时自动生成</b>（有仓库拉 README，无仓库用已抓页面正文让 flash 生成，来源标 pages）。</p>
    <div class="toolbar"><input id="q-sw" placeholder="搜索软件名 / vendor（全库）…" oninput="pageFilter('sw',this.value)">
      <select class="sel" id="dom-sw" onchange="pageDomain('sw',this.value)"><option value="all">全部领域</option></select>
      <span class="pager"><button class="pg-btn" id="pg-sw-prev" onclick="pageMove('sw',-1)">‹ 上一页</button><span id="pg-sw"></span><button class="pg-btn" id="pg-sw-next" onclick="pageMove('sw',1)">下一页 ›</button></span>
      <a class="dl" href="/api/export?type=software">⬇ 下载 CSV（全部软件）</a></div>
    <div class="tbl-wrap"><table id="sw"><thead><tr>
      <th>软件</th><th>类别</th><th>vendor/org</th><th>语言</th><th>仓库</th><th>主页</th><th>提及</th><th>实例</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 协议 -->
  <div class="view" id="view-protocol">
    <div class="card"><div class="section-title" style="margin:0 0 10px">按类别</div><div class="bars" id="prByCat"></div></div>
    <p class="note">单击协议行展开 <b>flash 摘要</b>（用途/频段/常配套软件），双击弹出详情卡片。摘要在<b>爬取时自动生成</b>。</p>
    <div class="toolbar"><input id="q-pr" placeholder="搜索协议名（全库）…" oninput="pageFilter('pr',this.value)">
      <select class="sel" id="dom-pr" onchange="pageDomain('pr',this.value)"><option value="all">全部领域</option></select>
      <span class="pager"><button class="pg-btn" id="pg-pr-prev" onclick="pageMove('pr',-1)">‹ 上一页</button><span id="pg-pr"></span><button class="pg-btn" id="pg-pr-next" onclick="pageMove('pr',1)">下一页 ›</button></span>
      <a class="dl" href="/api/export?type=protocol">⬇ 下载 CSV（全部协议）</a></div>
    <div class="tbl-wrap"><table id="pr"><thead><tr>
      <th>协议</th><th>类别</th><th>提及</th><th>摘要</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 硬件/设备 -->
  <div class="view" id="view-hardware">
    <div class="card"><div class="section-title" style="margin:0 0 10px">按类别</div><div class="bars" id="hwByCat"></div></div>
    <p class="note">硬件/设备已升为一等实体（水听器 / 声学 modem / 声呐 / VLF 接收机 / SDR 硬件 等），随爬取自动抽取归类。</p>
    <div class="toolbar"><input id="q-hw" placeholder="搜索设备名 / vendor（全库）…" oninput="pageFilter('hw',this.value)">
      <select class="sel" id="dom-hw" onchange="pageDomain('hw',this.value)"><option value="all">全部领域</option></select>
      <span class="pager"><button class="pg-btn" id="pg-hw-prev" onclick="pageMove('hw',-1)">‹ 上一页</button><span id="pg-hw"></span><button class="pg-btn" id="pg-hw-next" onclick="pageMove('hw',1)">下一页 ›</button></span>
      <a class="dl" href="/api/export?type=hardware">⬇ 下载 CSV（全部硬件）</a></div>
    <div class="tbl-wrap"><table id="hw"><thead><tr>
      <th>设备</th><th>类别</th><th>vendor/org</th><th>主页</th><th>提及</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 资产 -->
  <div class="view" id="view-asset">
    <p class="note">资产 = 抽取到的“可达服务端点（归属某软件）”。<b>在线状态为模型抽取值，非主动探活结果</b>，不代表当前真实可达；后续可加 probe 校验。</p>
    <div class="cols">
      <div class="card"><div class="section-title" style="margin:0 0 10px">按所属软件</div><div class="bars" id="asBySw"></div></div>
      <div class="card"><div class="section-title" style="margin:0 0 10px">端点信息完整度</div><div class="bars" id="asInfo"></div></div>
    </div>
    <div class="toolbar"><input id="q-as" placeholder="过滤软件 / host / ip / 地点…" oninput="filterTable('as',this.value)"><a class="dl" href="/api/export?type=asset">⬇ 下载 CSV（全部资产）</a></div>
    <div class="tbl-wrap"><table id="as"><thead><tr>
      <th>所属软件</th><th>端点</th><th>host</th><th>端口</th><th>IP</th><th>版本</th><th>运营/呼号</th><th>地点</th><th>访问</th><th>抽取状态</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 聚合站 -->
  <div class="view" id="view-aggregator">
    <p class="note">聚合站 = 列出大量实例的目录/地图/接收机列表/论坛，可回灌 frontier 发现更多实例。</p>
    <div class="card"><div class="section-title" style="margin:0 0 10px">按类型</div><div class="bars" id="agByType"></div></div>
    <div class="toolbar"><input id="q-ag" placeholder="过滤域名…" oninput="filterTable('ag',this.value)"><a class="dl" href="/api/export?type=aggregator">⬇ 下载 CSV（全部聚合站）</a></div>
    <p class="note">单击聚合站行展开 <b>flash 摘要</b>（做什么/聚合哪些软件/覆盖范围），双击弹出详情卡片。摘要在<b>爬取时自动生成</b>。</p>
    <div class="tbl-wrap"><table id="ag"><thead><tr>
      <th>域名</th><th>类型</th><th>列出数</th><th>聚合软件</th><th>URL</th><th>更新</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 领域分布 -->
  <div class="view" id="view-domain">
    <p class="note">领域是可扩展维度：新主题只需新增领域/分类/批次即可入库并在此按域分组，无需改核心流程。下表为各领域下已归类的软件/协议/硬件实体数。</p>
    <div class="tbl-wrap"><table id="dm"><thead><tr>
      <th>领域</th><th>slug</th><th>父领域</th><th>软件</th><th>协议</th><th>硬件</th><th>合计</th>
    </tr></thead><tbody></tbody></table></div>
  </div>

  <!-- 流水线 -->
  <div class="view" id="view-pipeline">
    <div class="cols">
      <div class="card"><div class="section-title" style="margin:0 0 10px">Frontier 来源</div><div class="bars" id="bySource"></div></div>
      <div class="card"><div class="section-title" style="margin:0 0 10px">抽取页面分类 (page_class)</div><div class="bars" id="byClass"></div></div>
    </div>
    <div class="section-title">抓取运行历史</div>
    <div class="tbl-wrap"><table id="runs"><thead><tr>
      <th>开始</th><th>模式</th><th>抓取</th><th>OK</th><th>Keep</th><th>Harvest</th><th>资产</th><th>发现</th><th>入队</th><th>拦截</th><th>耗时</th>
    </tr></thead><tbody></tbody></table></div>
  </div>
</section>

<!-- ===== 搜索页 ===== -->
<section class="page" id="page-search">
  <div class="section-title">搜索 · 检索已提炼的结构化数据（软件 / 协议 / 资产 / 聚合站）；关键词 + BGE 向量召回作为 AI 参考，AI 流式作答</div>
  <div class="qbar">
    <input type="text" id="s-q" placeholder="输入一个问题，如：支持 ADS-B 的开源接收机 / 带网口的水声软件…（检索库内软件/协议/资产/聚合站）" onkeydown="if(event.key==='Enter')runSearch()">
    <select class="sel" id="s-kind">
      <option value="all">全部类型</option>
      <option value="software">软件</option>
      <option value="protocol">协议</option>
      <option value="hardware">硬件</option>
      <option value="asset">资产</option>
      <option value="aggregator">聚合站</option>
    </select>
    <button class="btn" id="s-go" onclick="runSearch()">搜索</button>
  </div>
  <div class="status-line">
    <span id="s-idx" class="muted"></span>
    <button class="btn ghost" onclick="reindex()">重建索引</button>
    <span id="s-note" class="muted"></span>
  </div>
  <!-- AI 流式作答（关键词 + BGE 召回作为参考，不单独展示两栏结果） -->
  <div class="srch-sec" id="sec-agentic">
    <div class="sec-h">🤖 AI 回答（流式） <span class="cnt" id="s-cost"></span></div>
    <div id="s-answer"><div class="empty">输入问题后点搜索</div></div>
    <div id="s-groups"></div>
    <div id="s-sub"></div>
  </div>
  <!-- 命中结果：看板同款一条一条；点一下展开摘要，双击弹卡片；分页；可下载全字段 JSON -->
  <div class="srch-sec">
    <div class="sec-h">📋 命中结果 <span class="cnt" id="s-res-cnt"></span>
      <button class="pg-btn" id="s-dl" onclick="downloadSearchJson()" style="margin-left:auto" disabled>下载 JSON</button>
    </div>
    <div class="tbl-wrap"><table id="s-res"><thead><tr>
      <th style="width:74px">类型</th><th>名称</th><th>说明</th><th style="width:130px">链接</th><th style="width:72px">相关度</th>
    </tr></thead><tbody><tr><td colspan="5" class="empty">暂无结果</td></tr></tbody></table></div>
    <div style="margin-top:8px"><span class="pager">
      <button class="pg-btn" id="pg-sr-prev" onclick="srPage(-1)">‹ 上一页</button>
      <span id="pg-sr"></span>
      <button class="pg-btn" id="pg-sr-next" onclick="srPage(1)">下一页 ›</button>
    </span></div>
  </div>
</section>

</main>
<div class="modal" id="modal" onclick="if(event.target===this)closeCard()">
  <div class="modal-card"><button class="modal-x" onclick="closeCard()">×</button><div id="modal-body"></div></div>
</div>
<script>
const $=(s)=>document.querySelector(s);
const esc=(s)=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const num=(n)=>Number(n||0).toLocaleString();
const pct=(n)=>((n||0)*100).toFixed(1)+'%';
const short=(u)=>{try{const x=new URL(u);return x.host+x.pathname.slice(0,44)}catch{return u}};
const time=(t)=>{if(!t)return '-';const d=new Date(t);return isNaN(d)?esc(t):d.toLocaleString('zh-CN',{hour12:false})};
const dur=(ms)=>{ms=ms||0;if(ms<1000)return ms+'ms';const s=ms/1000;if(s<60)return s.toFixed(1)+'s';return (s/60).toFixed(1)+'m'};
const dash='<span class="muted">-</span>';
const link=(u,t)=>u?\`<a href="\${esc(u)}" target="_blank" rel="noopener">\${esc(t||short(u))}</a>\`:dash;

function kpi(label,value,cls,sub){return \`<div class="card kpi"><div class="label">\${label}</div><div class="value \${cls||''}">\${value}</div><div class="sub">\${sub||''}</div></div>\`}
function bars(el,rows,label,collapseAfter){
  if(!rows.length){el.innerHTML='<div class="empty">暂无数据</div>';return}
  const max=Math.max(1,...rows.map(r=>r.count));
  // 长列表默认只展示前 collapseAfter 项，其余点击「展开全部」查看（展开状态跨刷新保留在容器 class 上）。
  const n=(collapseAfter&&rows.length>collapseAfter+1)?collapseAfter:rows.length;
  let html=rows.map((r,i)=>\`<div class="bar\${i>=n?' bar-hidden':''}"><span class="k" title="\${esc(label(r))}">\${esc(label(r))}</span><span class="track"><span class="fill" style="width:\${(r.count/max*100).toFixed(1)}%"></span></span><span class="v">\${num(r.count)}</span></div>\`).join('');
  if(rows.length>n) html+=\`<div class="bar-toggle" onclick="barsToggle(this)" data-more="\${rows.length-n}">\${el.classList.contains('bars-open')?'收起 ▲':'展开全部 +'+(rows.length-n)+' ▼'}</div>\`;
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
  const row=(d,child)=>\`<tr><td style="padding-left:\${child?28:10}px">\${child?'<span class="muted">↳ </span>':''}<b>\${esc(d.nameZh)}</b>\${(!child&&kidsBy[d.domainId])?' <span class="muted" style="font-weight:400;font-size:11px">含子域</span>':''}</td><td class="muted">\${esc(d.domainId)}</td><td class="muted">\${esc(d.parentId||'')||dash}</td><td>\${num(d.software)}</td><td>\${num(d.protocol)}</td><td>\${num(d.hardware)}</td><td><b>\${num(d.total)}</b></td></tr>\`;
  const rows=[];
  tops.forEach(p=>{ rows.push(row(p,false)); (kidsBy[p.domainId]||[]).slice().sort((a,b)=>b.total-a.total).forEach(k=>rows.push(row(k,true))); });
  return rows;
}
function synth(rows){return rows.map(r=>({count:r.count,k:r.k}));}
function fill(id,rows,cols){
  const tb=$('#'+id+' tbody');
  if(!rows.length){tb.innerHTML=\`<tr><td colspan="\${cols}" class="empty">暂无数据</td></tr>\`;return}
  tb.innerHTML=rows.join('');
}
function filterTable(id,q){
  q=q.trim().toLowerCase();
  document.querySelectorAll('#'+id+' tbody tr').forEach(tr=>{
    tr.style.display=!q||tr.textContent.toLowerCase().includes(q)?'':'none';
  });
}
// tabs
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
  t.classList.add('active');
  $('#view-'+t.dataset.view).classList.add('active');
});

// ===== 顶部大导航切换 =====
let curPage='dashboard';
document.querySelectorAll('.nav-btn').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('.nav-btn').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.page').forEach(x=>x.classList.remove('active'));
  b.classList.add('active');
  curPage=b.dataset.page;
  $('#page-'+curPage).classList.add('active');
  if(curPage==='search') loadIndexStats();
});

// ===== 功能1：搜索（一次同时跑三种方式）=====
async function loadIndexStats(){
  try{
    const r=await (await fetch('/api/search/stats')).json();
    const busy=r.reindex&&r.reindex.running;
    $('#s-idx').textContent='索引：FTS '+num(r.index.fts)+' 条 · 向量 '+num(r.index.vec)+' 条'+(busy?'（向量重建中…）':'');
  }catch(e){}
}
async function reindex(){
  $('#s-note').textContent='已触发重建，向量索引在后台生成（万级需数分钟）…';
  try{ await fetch('/api/search/reindex',{method:'POST'}); }catch(e){}
  setTimeout(loadIndexStats,1500);
}
const kindZh=(k)=>({software:'软件',protocol:'协议',hardware:'硬件',asset:'资产',aggregator:'聚合站'}[k]||k);
const kindCls={software:'b-accent',protocol:'b-purple',hardware:'b-warn',asset:'b-good',aggregator:'b-pink'};

// ---- 搜索结果状态（命中列表 + 客户端分页）----
let srState={hits:[],groups:null,page:0,perPage:10,q:'',kind:'all'};
let srES=null;

// 涉及的实体：点击才展开（协议/软件/资产/聚合平台）。
function groupDetails(groups){
  const order=[['protocol','协议'],['software','软件'],['asset','资产'],['aggregator','聚合平台']];
  const total=order.reduce((n,[k])=>n+(((groups&&groups[k])||[]).length),0);
  if(!total)return '';
  const secs=order.map(([k,lab])=>{
    const list=(groups&&groups[k])||[];
    if(!list.length)return '';
    const chips=list.map(h=>'<span class="chip" title="'+esc((h.body||'').slice(0,160))+'">'+(h.url?'<a href="'+esc(h.url)+'" target="_blank" rel="noopener">'+esc(h.title)+'</a>':esc(h.title))+'</span>').join('');
    return '<div class="chips" style="margin:2px 0 8px">'+lab+'（'+list.length+'）：'+chips+'</div>';
  }).join('');
  return '<details style="margin-top:8px"><summary class="muted" style="cursor:pointer;font-size:12px">涉及的实体（'+total+'）— 点击展开</summary><div style="margin-top:8px">'+secs+'</div></details>';
}

// 结果行：看板同款（软件→sw / 协议→pr / 聚合站→ag 可展开摘要与卡片；资产仅弹说明卡片）。
function resRow(h,idx){
  const canon=h.kind==='aggregator'?(h.url||''):(h.title||'');
  const tri=h.kind==='asset'?'':'<span class="muted tri">▸</span> ';
  return '<tr data-kind="'+esc(h.kind)+'" data-canon="'+esc(canon)+'" data-idx="'+idx+'">'+
    '<td><span class="badge '+(kindCls[h.kind]||'')+'">'+esc(kindZh(h.kind))+'</span></td>'+
    '<td>'+tri+'<b>'+esc(h.title||'(无标题)')+'</b></td>'+
    '<td class="muted" style="white-space:normal">'+esc((h.body||'').slice(0,140))+'</td>'+
    '<td>'+(h.url?link(h.url):dash)+'</td>'+
    '<td><span class="score">'+(h.score*100).toFixed(0)+'%</span></td></tr>';
}
function renderResPage(){
  const p=srState, start=p.page*p.perPage, slice=p.hits.slice(start,start+p.perPage);
  fill('s-res',slice.map((h,i)=>resRow(h,start+i)),5);
  bindResInteract();
  const pages=Math.max(1,Math.ceil(p.hits.length/p.perPage)), cur=Math.min(pages,p.page+1);
  $('#pg-sr').textContent=p.hits.length?('第 '+cur+'/'+pages+' 页 · 共 '+num(p.hits.length)+' 条'):'';
  $('#pg-sr-prev').disabled=p.page<=0;
  $('#pg-sr-next').disabled=start+p.perPage>=p.hits.length;
}
function srPage(d){
  const p=srState, np=p.page+d;
  if(np<0||np*p.perPage>=p.hits.length)return;
  p.page=np; renderResPage();
}
function srExpand(tr){
  const kind=tr.dataset.kind;
  if(kind==='asset')return; // 资产无摘要展开
  const tableId=kind==='protocol'?'pr':(kind==='aggregator'?'ag':'sw');
  const nx=tr.nextElementSibling;
  if(nx&&nx.classList.contains('detail-row')){ nx.remove(); tr.classList.remove('open'); return; }
  insertDetail(tableId,tr,tr.dataset.canon);
}
function srCard(tr){
  const kind=tr.dataset.kind;
  if(kind==='asset'){
    const h=srState.hits[Number(tr.dataset.idx)]||{};
    $('#modal-body').innerHTML='<h3>'+esc(h.title||'资产')+'</h3><div class="msum">'+esc(h.body||'暂无详情')+'</div>'+(h.url?'<div style="margin-top:10px">'+link(h.url)+'</div>':'');
    $('#modal').classList.add('show'); return;
  }
  const tableId=kind==='protocol'?'pr':(kind==='aggregator'?'ag':'sw');
  openCard(tableId,tr.dataset.canon);
}
function bindResInteract(){
  const tb=$('#s-res tbody'); if(!tb||tb.dataset.bound)return; tb.dataset.bound='1';
  let timer=null;
  tb.addEventListener('click',e=>{
    if(e.target.closest('a'))return;
    const tr=e.target.closest('tr[data-kind]'); if(!tr)return;
    clearTimeout(timer); timer=setTimeout(()=>srExpand(tr),230);
  });
  tb.addEventListener('dblclick',e=>{
    const tr=e.target.closest('tr[data-kind]'); if(!tr)return;
    clearTimeout(timer); srCard(tr);
  });
}
function downloadSearchJson(){
  if(!srState.q)return;
  window.open('/api/search/export?kind='+encodeURIComponent(srState.kind)+'&limit=40&q='+encodeURIComponent(srState.q),'_blank');
}

// 流式搜索：SSE 先回结果表，再逐块流式作答。
function runSearch(){
  const q=$('#s-q').value.trim(); if(!q)return;
  const kind=$('#s-kind').value;
  if(srES){ try{srES.close()}catch(e){} }
  srState={hits:[],groups:null,page:0,perPage:10,q,kind};
  $('#s-note').textContent=''; $('#s-go').disabled=true; $('#s-dl').disabled=true;
  $('#s-cost').textContent=''; $('#s-groups').innerHTML=''; $('#s-sub').innerHTML='';
  $('#s-res-cnt').textContent=''; $('#pg-sr').textContent='';
  fill('s-res',[],5);
  $('#s-answer').innerHTML='<div class="answer" id="s-ans-txt"><span class="muted">检索中…</span></div>';
  let answer='';
  const es=new EventSource('/api/search/stream?limit=40&kind='+encodeURIComponent(kind)+'&q='+encodeURIComponent(q));
  srES=es;
  es.addEventListener('results',ev=>{
    let d={}; try{d=JSON.parse(ev.data)}catch(e){return;}
    srState.hits=d.hits||[]; srState.groups=d.groups||null; srState.page=0;
    $('#s-res-cnt').textContent=srState.hits.length?'('+srState.hits.length+')':'';
    $('#s-dl').disabled=!srState.hits.length;
    renderResPage();
    $('#s-groups').innerHTML=groupDetails(d.groups);
    $('#s-sub').innerHTML=(d.subQueries&&d.subQueries.length)
      ?'<details style="margin-top:6px"><summary class="muted" style="cursor:pointer;font-size:12px">检索子查询（'+d.subQueries.length+'）</summary><div class="chips" style="margin-top:8px">'+d.subQueries.map(x=>'<span class="chip">'+esc(x)+'</span>').join('')+'</div></details>':'';
    const el=$('#s-ans-txt'); if(el&&!answer)el.innerHTML='<span class="muted">AI 生成中…</span>';
  });
  es.addEventListener('delta',ev=>{
    let d={}; try{d=JSON.parse(ev.data)}catch(e){return;}
    answer+=d.t||''; const el=$('#s-ans-txt'); if(el)el.textContent=answer;
  });
  es.addEventListener('done',ev=>{
    try{const d=JSON.parse(ev.data); if(d.costNote)$('#s-cost').textContent=d.costNote;}catch(e){}
    const el=$('#s-ans-txt'); if(el&&!answer)el.innerHTML='<span class="muted">（无答案）</span>';
    try{es.close()}catch(e){} srES=null; $('#s-go').disabled=false; loadIndexStats();
  });
  es.addEventListener('error',ev=>{
    let msg=''; try{msg=JSON.parse(ev.data).message}catch(e){}
    if(msg){ $('#s-answer').innerHTML='<div class="answer">出错：'+esc(msg)+'</div>'; }
    else if(!answer && srES===es){ const el=$('#s-ans-txt'); if(el)el.innerHTML='<span class="muted">连接中断</span>'; }
    try{es.close()}catch(e){} srES=null; $('#s-go').disabled=false;
  });
}

// ===== 功能3：GitHub / 协议 摘要（内嵌看板软件页 & 协议页）=====
const jarr=(j)=>{try{const a=JSON.parse(j||'[]');return Array.isArray(a)?a:[]}catch{return[]}};
// 软件/协议表格分页：一次只加载一页，该页每行的摘要随页返回。
const ghMap={}, protoMap={}, agMap={};
const expandedSw=new Set(), expandedPr=new Set(), expandedAg=new Set();
const pg={sw:{offset:0,limit:50,total:0,q:'',domain:'all'},pr:{offset:0,limit:50,total:0,q:'',domain:'all'},hw:{offset:0,limit:50,total:0,q:'',domain:'all'}};
const pgApi={sw:'/api/software/page',pr:'/api/protocol/page',hw:'/api/hardware/page'};
async function loadPage(id){
  const p=pg[id];
  let r;
  try{ r=await(await fetch(pgApi[id]+'?offset='+p.offset+'&limit='+p.limit+'&domain='+encodeURIComponent(p.domain||'all')+'&q='+encodeURIComponent(p.q))).json(); }catch(e){ return; }
  p.total=r.total||0;
  const rows=r.rows||[];
  if(id==='sw'){
    rows.forEach(x=>{ghMap[x.canonical]=x.summary||null;});
    // 行内字段（仓库/主页/vendor/语言/类别）已由后端合并（摘要优先、实体兜底），与详情卡片同源，前端直接展示。
    fill('sw',rows.map(x=>{const mk=x.hasSummary?' <span class="badge b-good" style="font-size:9px">摘要</span>':'';
      return \`<tr data-canon="\${esc(x.canonical)}"><td title="\${esc(x.canonical)}"><span class="muted tri">▸</span> <b>\${esc(x.canonical)}</b>\${mk}</td><td><span class="badge b-accent">\${esc(x.category||'其他')}</span></td><td>\${esc(x.vendor||'')||dash}</td><td>\${esc(x.lang||'')||dash}</td><td>\${link(x.repoUrl)}</td><td>\${link(x.homepage)}</td><td>\${num(x.mentionCount)}</td><td>\${num(x.instanceCount)}</td></tr>\`}),8);
    bindRowInteract('sw'); reapplyDetails('sw',expandedSw);
  }else if(id==='pr'){
    rows.forEach(x=>{protoMap[x.canonical]=x.summary||null;});
    fill('pr',rows.map(x=>{const s=x.summary;const mk=(s&&s.status==='ok')?'<span class="badge b-good">有摘要</span>':dash;return \`<tr data-canon="\${esc(x.canonical)}"><td><span class="muted tri">▸</span> <b>\${esc(x.canonical)}</b></td><td><span class="badge b-purple">\${esc(x.category||'其他')}</span></td><td>\${num(x.mentionCount)}</td><td>\${mk}</td></tr>\`}),4);
    bindRowInteract('pr'); reapplyDetails('pr',expandedPr);
  }else{
    fill('hw',rows.map(x=>\`<tr><td title="\${esc(x.canonical)}"><b>\${esc(x.canonical)}</b></td><td><span class="badge b-warn">\${esc(x.category||'其他')}</span></td><td>\${esc(x.vendor||'')||dash}</td><td>\${link(x.homepage)}</td><td>\${num(x.mentionCount)}</td></tr>\`),5);
  }
  const pages=Math.max(1,Math.ceil(p.total/p.limit)), cur=Math.min(pages,Math.floor(p.offset/p.limit)+1);
  $('#pg-'+id).textContent='第 '+cur+'/'+pages+' 页 · 共 '+num(p.total)+' 条';
  $('#pg-'+id+'-prev').disabled=p.offset<=0;
  $('#pg-'+id+'-next').disabled=p.offset+p.limit>=p.total;
}
function pageDomain(id,v){ pg[id].domain=v||'all'; pg[id].offset=0; loadPage(id); }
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
const pfTimer={};
function pageFilter(id,q){
  clearTimeout(pfTimer[id]);
  pfTimer[id]=setTimeout(()=>{pg[id].q=q.trim();pg[id].offset=0;loadPage(id);},300);
}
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

// 展开行内容
function ghDetailHtml(canon){
  const g=ghMap[canon];
  if(!g||g.status!=='ok'||(!g.summary&&!g.purpose)) return '<span class="muted">暂无摘要 —— 下次爬取到该软件时会自动生成。</span>';
  const protos=jarr(g.protocols), ports=jarr(g.defaultPorts), deploy=jarr(g.deployment), tech=jarr(g.techStack), hw=jarr(g.hardware);
  let h='';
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
  if(!p||p.status!=='ok'||!p.summary) return '<span class="muted">暂无摘要 —— 下次爬取到该协议时会自动生成。</span>';
  const bands=jarr(p.bands), uses=jarr(p.uses), sw=jarr(p.relatedSoftware);
  return '<div class="gh-sum">'+esc(p.summary)+'</div><div class="gh-meta">'+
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
const detailMaps={sw:ghMap,pr:protoMap,ag:agMap};
const detailFetch={sw:fetchGh,pr:fetchProto,ag:fetchAgg};
const detailHtml={sw:ghDetailHtml,pr:protoDetailHtml,ag:agDetailHtml};
const expandedSets={sw:expandedSw,pr:expandedPr,ag:expandedAg};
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
      '<div class="msum">'+(esc(g.purpose||'')?('<b>'+esc(g.purpose)+'</b><br>'):'')+esc(g.summary||'暂无摘要')+'</div>';
  }else if(tableId==='ag'){
    const a=(await fetchAgg(canon))||{};
    const sw=jarr(a.listsSoftware), cov=jarr(a.coverage);
    html='<h3>'+esc(a.domain||canon)+'</h3><div class="kv">'+
      '<span class="kk">类型</span><span>'+(esc(a.aggType||'')||dash)+'</span>'+
      '<span class="kk">聚合软件</span><span>'+(esc(sw.join('、'))||dash)+'</span>'+
      '<span class="kk">覆盖</span><span>'+(esc(cov.join('、'))||dash)+'</span>'+
      '<span class="kk">URL</span><span>'+(a.url?link(a.url):dash)+'</span></div>'+
      '<div class="msum">'+(esc(a.purpose||'')?('<b>'+esc(a.purpose)+'</b><br>'):'')+esc(a.summary||'暂无摘要')+'</div>';
  }else{
    const p=(await fetchProto(canon))||{};
    const bands=jarr(p.bands), uses=jarr(p.uses), sw=jarr(p.relatedSoftware);
    html='<h3>'+esc(canon)+'</h3><div class="kv">'+
      '<span class="kk">类别</span><span>'+(esc(p.category||'')||dash)+'</span>'+
      '<span class="kk">频段</span><span>'+(esc(bands.join('、'))||dash)+'</span>'+
      '<span class="kk">用途</span><span>'+(esc(uses.join('、'))||dash)+'</span>'+
      '<span class="kk">常配软件</span><span>'+(esc(sw.join('、'))||dash)+'</span></div>'+
      '<div class="msum">'+(esc(p.purpose||'')?('<b>'+esc(p.purpose)+'</b><br>'):'')+esc(p.summary||'暂无摘要')+'</div>';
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

const statBadge=(s)=>{const m={online:'b-good',offline:'b-bad'};return \`<span class="badge \${m[s]||''}">\${esc(s||'unknown')}</span>\`};
const accessBadge=(a)=>{const m={open:'b-good',login:'b-warn'};return \`<span class="badge \${m[a]||''}">\${esc(a||'unknown')}</span>\`};

async function tick(){
  let s;
  try{ s=await (await fetch('/api/snapshot?recent=200')).json(); }
  catch(e){ $('#ts').textContent='连接失败，重试中…'; return; }
  $('#ts').textContent='更新于 '+time(s.generatedAt);
  if(s.db)$('#db').textContent=s.db;
  const f=s.frontier,p=s.pages,sw=s.software,pr=s.protocols,as=s.assets,ag=s.aggregators,ex=s.extraction;

  $('#kpis').innerHTML=[
    kpi('软件/代码',num(sw.total),'accent',\`带仓库 \${num(sw.withRepo)} · 待复核 \${num(sw.needsReview)}\`),
    kpi('协议',num(pr.total),'purple',pr.byCategory.length+' 类'),
    kpi('资产（可达实例）',num(as.total),'good',\`带端口 \${num(as.withPort)} · 带IP \${num(as.withIp)}\`),
    kpi('聚合站',num(ag.total),'pink',ag.byType.map(x=>x.aggType).slice(0,3).join(' / ')||'-'),
    kpi('已抽取页',num(ex.total),'',\`相关 \${num(ex.relevantAbove)} · 低相关 \${num(ex.relevantBelow)}\`),
    kpi('已抓页面',num(p.total),'',\`Keep \${num(p.keep)} · 待抽 \${num(p.extractionBacklog)}\`),
    kpi('Frontier 待抓',num(f.queued),f.queued?'warn':'',\`抓取中 \${num(f.fetching)} · 完成 \${num(f.done)}\`),
    kpi('抽取“在线”标记',num(as.online),'warn','模型抽取值·非探活'),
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
  fill('as',s.assetList.map(x=>\`<tr><td title="\${esc(x.software)}"><b>\${esc(x.software||'(未知)')}</b></td><td title="\${esc(x.url)}">\${link(x.url)}</td><td>\${esc(x.host||'')||dash}</td><td>\${x.port??dash}</td><td>\${esc(x.ip||'')||dash}</td><td>\${esc(x.version||'')||dash}</td><td>\${esc(x.operator||'')||dash}</td><td title="\${esc(x.location)}">\${esc(x.location||'')||dash}</td><td>\${accessBadge(x.access)}</td><td>\${statBadge(x.onlineStatus)}</td></tr>\`),10);

  // 聚合站
  bars($('#agByType'),ag.byType,(r)=>r.aggType,6);
  fill('ag',s.aggregatorList.map(x=>{
    let ls='';try{ls=(JSON.parse(x.listsSoftware||'[]')||[]).join(', ')}catch{ls=x.listsSoftware||''}
    const mk=x.hasSummary?' <span class="badge b-good" style="font-size:9px">摘要</span>':'';
    return \`<tr data-canon="\${esc(x.url||'')}"><td><span class="muted tri">▸</span> <b>\${esc(x.domain||'')||dash}</b>\${mk}</td><td><span class="badge b-pink">\${esc(x.aggType||'?')}</span></td><td>\${num(x.listedCount)}</td><td title="\${esc(ls)}">\${esc(ls)||dash}</td><td>\${link(x.url)}</td><td class="muted">\${time(x.updatedAt)}</td></tr>\`;
  }),6);
  bindRowInteract('ag'); reapplyDetails('ag',expandedAg);

  // 流水线
  bars($('#bySource'),s.frontierBySource,(r)=>r.source);
  bars($('#byClass'),ex.byClass,(r)=>r.pageClass,6);
  fill('runs',s.runs.map(x=>\`<tr><td class="muted">\${time(x.startedAt)}</td><td>\${esc(x.mode)}</td><td>\${num(x.fetched)}</td><td>\${num(x.ok)}</td><td>\${num(x.keep)}</td><td>\${pct(x.harvestRate)}</td><td>\${num(x.asset)}</td><td>\${num(x.discovery)}</td><td>\${num(x.enqueued)}</td><td>\${num(x.blocked)}</td><td class="muted">\${dur(x.durationMs)}</td></tr>\`),11);
}
tick(); loadPage('sw'); loadPage('pr'); loadPage('hw');
setInterval(tick, 5000);
</script>
</body>
</html>`;
