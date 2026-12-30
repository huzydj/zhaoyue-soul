// Only numeric aggregates and known status values enter the report. Never include raw journal fields.
import { deliveryCounts, timingTag } from './qq-timing.js';

export function parseTiming(line) {
  const pos = line.indexOf(timingTag);
  if (pos < 0) return;
  try {
    const row = JSON.parse(line.slice(pos + timingTag.length));
    if (['sent','partial','queued','unsent','failed','unknown'].includes(row?.outcome) &&
        Number.isSafeInteger(row.done) && row.done >= 0 && row.n >= 1) return row;
  } catch { /* ignore unrelated or truncated logs */ }
}
function delta(row, to, from) {
  const start = from ? row[from] : 0;
  return Number.isSafeInteger(row[to]) && Number.isSafeInteger(start) && row[to] >= start ? row[to] - start : undefined;
}
export function report(rows) {
  const lines = ['主人 QQ 已结算样本 ' + rows.length + ' 轮，单位毫秒'];
  const count = test => rows.filter(test).length;
  lines.push(['sent','partial','queued','unsent','failed','unknown'].map(k => k+' '+count(r=>r.outcome===k)).join('  '));
  const d = deliveryCounts(rows);
  lines.push(`有记录的投递段数，确认 ${d.confirmedParts} 段，暂存 ${d.deferredParts} 段，排队 ${d.queuedParts} 段，未知 ${d.unknownParts} 段`);
  lines.push(`中断 ${d.interrupted} 轮，续接上下文 ${d.resumed} 轮。续接不计入送达段数。`);
  const usable = rows.filter(r => Number.isSafeInteger(r.first) && r.continued == null && r.steps >= 1);
  lines.push('有正文回执且无后续合批并入 '+usable.length+' 轮，另有续批 '+count(r=>r.continued!=null)+' 轮');
  lines.push('SIWC 目录预热已完成 '+count(r=>r.warmHit!=null)+'，等待并发预热 '+count(r=>r.warmJoin!=null)+
    '，合批结束时 BGE 空载完成 '+count(r=>r.bgeLoaded===1)+'，向量降级 '+count(r=>r.vectorFallback!=null));
  lines.push('阶段 / 样本 / P50 / P95');
  function stat(name, group, end, start) {
    const v = group.map(r=>delta(r,end,start)).filter(Number.isFinite).sort((a,b)=>a-b);
    const n = v.length;
    if (!n) return;
    lines.push([name,n,(v[(n-1)>>1]+v[n>>1])/2,v[Math.ceil(.95*n)-1]].join('  '));
  }
  stat('批首入站到首条正文回执',usable,'first');
  stat('批末入站到首条正文回执',usable,'first','last');
  stat('批末到结束合批',usable,'flush','last');
  const quick = rows.filter(r=>r.n===1 && [1200,1500].includes(r.quickMs));
  if (quick.length || count(r=>r.quickFollow===1)) {
    const independent = quick.filter(r=>r.first!=null && r.continued==null && r.outcome==='sent');
    lines.push('短句提前处理 '+quick.length+' 轮，原等待窗口内收到后续批 '+count(r=>r.quickFollow===1)+' 轮');
    stat('短句入站到结束合批',quick,'flush','last');
    stat('短句入站到首文本',independent.filter(r=>r.steps===1),'firstText','last');
    stat('短句入站到首条正文回执',independent,'first','last');
  }
  stat('连发同批最大间隔',usable.filter(r=>r.n>1),'maxGap');
  if (count(r=>r.typingHeld===1 || r.typingWaitMs>0)) {
    lines.push('输入提示延长合批 '+count(r=>r.typingHeld===1)+' 轮，其中等到补话 '+count(r=>r.typingFollow===1)+
      ' 轮，生成后等输入 '+count(r=>r.typingWaitMs>0)+' 轮');
    stat('生成后等输入',rows,'typingWaitMs');
  }
  stat('合批后准备',usable,'dispatch','flush');
  stat('合批后到首条回执',usable,'first','flush');
  stat('本轮刷新目录，批末到首条回执',usable.filter(r=>r.catalog!=null),'first','last');
  stat('本轮目录仍有效，批末到首条回执',usable.filter(r=>r.catalog==null && r.route==='siwc'),'first','last');
  stat('入队到领取',usable,'claim','dispatch');
  stat('领取到步骤开始',usable,'step','claim');
  stat('动态上下文渲染累计（整轮）',usable,'renderMs');
  stat('召回（可重叠）',usable,'recallEnd','recall');
  const prepared = rows.filter(r=>r.embedPreMs!=null);
  if (prepared.length) {
    lines.push('合批期嵌入已结算 '+prepared.length+'，可用 '+count(r=>r.embedPreReady===1)+'，领取后复用 '+count(r=>r.embedPreHit===1));
    stat('合批期嵌入',prepared,'embedPreMs');
    stat('复用后召回',usable.filter(r=>r.embedPreHit===1),'recallEnd','recall');
  }
  stat('向量阶段',usable,'vectorEnd','recall');
  stat('词法与融合',usable,'searchEnd','vectorEnd');
  stat('候选重排',usable,'recallEnd','searchEnd');
  stat('压缩检查（可重叠）',usable,'pressureEnd','pressure');
  stat('压缩检查内的订阅连接校验',usable,'pressureConnectionEnd','pressureConnection');
  stat('压缩检查内的订阅目录等待',usable,'pressureCatalogEnd','pressureCatalog');
  // A rare renewal can be invisible at P95. Keep the breakdown on that
  // exact turn instead of combining maxima from unrelated requests.
  let longest;
  for (const row of usable) {
    const ms = delta(row,'pressureEnd','pressure');
    if (ms > (longest?.ms ?? -1)) longest = { row, ms };
  }
  if (longest) {
    const { row, ms } = longest;
    const parts = [`最长压缩检查 ${ms} 毫秒`];
    for (const [key, label] of [['pressureConnection','订阅连接校验'],['pressureCatalog','订阅目录等待']]) {
      const duration = delta(row,key+'End',key);
      if (duration !== undefined && row[key] >= row.pressure && row[key+'End'] <= row.pressureEnd)
        parts.push(`${label} ${duration} 毫秒`);
    }
    lines.push(parts.join('，'));
  }
  stat('步骤开始到请求流入口',usable,'stream','step');
  stat('订阅第一道校验',usable,'gateEnd','gate');
  stat('订阅目录前台等待',usable,'catalogEnd','catalog');
  const single=usable.filter(r=>r.steps===1);
  const wires = rows.filter(r=>Number.isSafeInteger(r.siwcSends) && r.siwcSends > 0);
  if (wires.length) {
    const n = fn => wires.filter(fn).length;
    lines.push('SIWC 首步末次发送 '+wires.length+' 轮，增量 '+n(r=>r.siwcDelta===1)+
      '，全量带断点 '+n(r=>r.siwcMarks>0)+'，仅缓存键 '+n(r=>r.siwcKeyed===1&&r.siwcMarks===0)+
      '，断点字段被拒 '+n(r=>r.siwcRejected===1&&r.siwcKeyRejected===0)+'，缓存键被拒 '+n(r=>r.siwcKeyRejected===1)+
      '，停用 '+n(r=>r.siwcBlocked===1)+'，多次发送 '+n(r=>r.siwcSends>1));
    for (const [label,match] of [['增量',r=>r.siwcDelta===1],['全量带断点',r=>r.siwcMarks>0],
      ['全量无断点',r=>r.siwcDelta===0&&r.siwcMarks===0]]) {
      const group = single.filter(r=>r.route==='siwc' && match(r) && Number.isSafeInteger(r.input) && r.input>0 &&
        Number.isSafeInteger(r.cached) && r.cached>=0 && r.cached<=r.input);
      if (!group.length) continue;
      lines.push('SIWC '+label+' 单步缓存读占比 '+(100*group.reduce((s,r)=>s+r.cached,0)/group.reduce((s,r)=>s+r.input,0)).toFixed(2)+'%（'+group.length+' 轮）');
      stat('SIWC '+label+' 流入口到首文本',group,'firstText','stream');
    }
  }
  for(const route of ['siwc','api','other']) {
    const group=single.filter(r=>r.route===route);
    const tokens = group.filter(r=>Number.isSafeInteger(r.input) && r.input>0 && Number.isSafeInteger(r.cached) && r.cached>=0 && r.cached<=r.input);
    if (tokens.length) lines.push(route+' 单步缓存读占比 '+(100*tokens.reduce((n,r)=>n+r.cached,0)/tokens.reduce((n,r)=>n+r.input,0)).toFixed(2)+'%（'+tokens.length+' 轮）');
    stat(route+' 单步流入口到首文本',group,'firstText','stream');
    stat(route+' 单步流入口到生成完毕',group,'modelEnd','stream');
  }
  stat('轮结束到首发调用',usable,'send','turnEnd');
  stat('首发调用到回执',usable,'first','send');
  stat('首次进度或等候提示回执',rows,'progress');
  lines.push('阶段可重叠，不能相加。回执来自 OneBot，手机显示时间未知。样本少时 P95 可能就是最大值。');
  return lines.join('\n');
}
