
import {strict as a} from 'node:assert';
import test from 'node:test';
import {reconcile} from '../src/show/reconcile.js';
import {nowShowing} from '../src/bulletin/now.js';
import {turnOverview} from '../src/show/overview.js';
import {bulletinAudit,audienceReport} from '../src/bulletin/review.js';
import {reservations} from '../src/program/capacity.js';
import {setUp,slot} from './support.js';

// 两场：first 在 hall，second 计划 300 开演、280 开放入场，与 first 共用舞台、入口、灯光台与投影机。
function twoShows() {
  const f=setUp();
  f.plan([slot('first',120),slot('second',300)]);
  f.open('first',100);
  f.ready('first',100);
  return f;
}

// 制造两次暂停：灯后一次人工暂停、恢复后一次设备故障暂停（故障在 live 期间触发并自动暂停）。
// 各动作时刻严格递增，因为服务器时钟不允许回退。
function twoPauses(f:ReturnType<typeof setUp>,timings:Record<string,number>) {
  f.run('chief',timings.start,'start',{},'first');
  f.run('tech',timings.start,'cue',{cue:'lamp',action:'run'},'first');
  f.run('chief',timings.hold1,'hold',{reason:'入场排队延误，先稳住现场'},'first');
  // 暂停当下不允许办理提示：演出状态为 held，cue 被 run-state 拒绝。
  f.fails(()=>f.run('tech',timings.hold1+1,'cue',{cue:'screen',action:'run'},'first'),'run-state');
  f.run('chief',timings.resume1,'resume',{},'first');
  f.run('tech',timings.trouble,'trouble',
    {id:'beam',device:'projector',basis:'主段投影无画面'});
  // 故障自动形成第二次暂停，held 期间 cue 同样被拒绝。
  f.fails(()=>f.run('tech',timings.trouble+1,'cue',{cue:'screen',action:'run'},'first'),'run-state');
  f.run('chief',timings.repair,'repair',{id:'beam',resolution:'重新接线并复测'});
  f.run('tech',timings.check,'check',{kind:'device',key:'projector'},'first');
  f.run('chief',timings.resume2,'resume',{},'first');
}

test('两次暂停后仍有余量：完整段落办结，暂停时间不计入表演也不压缩清场',t=>{
  const f=twoShows();
  t.after(()=>f.store.close());
  // 18 名观众在入场开放、开演前进场。
  f.run('aud',105,'headcount',{kind:'in',quantity:18},'first');
  // 开演 120；人工暂停 130-140（10秒）、恢复后故障暂停 145-157（12秒），共停 22 秒。
  twoPauses(f,{start:120,hold1:130,resume1:140,trouble:145,repair:155,check:156,resume2:157});

  // 非关键提示 voice（at=5）先按前置略过；其后关键提示 screen 即使带原因也不可略（critical 拒绝）。
  f.run('tech',158,'cue',{cue:'voice',action:'skip',note:'改由场务现场口述'},'first');
  f.fails(()=>f.run('tech',159,'cue',{cue:'screen',action:'skip',note:'试图略过主段'},'first'),'critical');
  // 恢复后累计实际表演已达 15 秒（130-120 演出 + 157-160 演出），主段提示到点可办。
  f.run('tech',160,'cue',{cue:'screen',action:'run'},'first');

  // 关键提示已全部办结（voice 为非关键可略），可在 live 状态正常结束。
  f.run('chief',170,'end',{kind:'complete'},'first');
  const facts=reconcile(f.store.state(),'first',170);
  a.equal(facts.timing.heldSeconds,22,'两次暂停时长单独统计');
  a.equal(facts.timing.playingSeconds,28,'实际表演时间须扣除暂停');
  a.equal(facts.timing.overrun,0,'实际表演未超过节目时长 120 秒');
  a.deepEqual(facts.known.missingCritical,[],'无遗留关键提示');
  a.equal(facts.known.completion,'complete');

  // 观众看到的对外说明：暂停、恢复、办结顺序齐全，故障依据不外泄。
  const report=audienceReport(f.store.state(),'first');
  a.deepEqual(report.public.map(n=>n.kind),
    ['admission','live','held','resumed','held','resumed','completed']);
  a.equal(JSON.stringify(report.public).includes('重新接线'),false);
  a.equal(bulletinAudit(f.store.state(),1).consistent,true);

  // 观众 181 才全部离场；最低清场 12 秒，最早清场时刻为 170+12=182。
  f.fails(()=>f.run('chief',180,'clear',{basis:'有人且未满最低清场'},'first'),'occupants');
  f.run('aud',181,'headcount',{kind:'out',quantity:18},'first');
  f.fails(()=>f.run('chief',181,'clear',{basis:'同秒离场未满最低清场'},'first'),'turn-time');
  f.run('chief',182,'clear',{basis:'零人且满最低清场时长，合签清场'},'first');

  // 后场真正可准备时间：设备撤换 5 + 重新布置 5，自 182 起算，192 即完成撤换布置；
  // 但 second 入场窗口最早 280，开门仍受窗口约束，这里用设备预留区间校准可准备时刻。
  const ended=f.store.state().turns.find(v=>v.id==='first')!;
  const deviceWindow=reservations(f.store.state(),ended.slot,ended)
    .filter(r=>r.kind==='device');
  for (const r of deviceWindow) {
    a.equal(r.end,182+5,'设备预留到实际释放加撤换缓冲为止：'+r.resource);
  }
  // 192 试图开门早于 second 的入场窗口（280），被时间窗口拒绝而非资源冲突。
  f.fails(()=>f.run('chief',192,'open',{slot:'second',programme:1}),'time');
  // 进入入场窗口且撤换布置早已完成，second 可正常开门；公布的 300 点开演不被暂停改写。
  f.run('chief',280,'open',{slot:'second',programme:1});
  const next=f.store.state().turns.find(v=>v.id==='second')!;
  a.equal(next.status,'admission');
  a.equal(next.slot.starts,300);
});

test('两次暂停后临界来不及完整段落：到安全停点终止，延迟退场继续推后接班',t=>{
  const f=twoShows();
  t.after(()=>f.store.close());
  // 开演 120；人工暂停 130-210（80秒）、恢复后故障暂停 220-240（20秒），共停 100 秒。
  // 18 名观众在开演前入场，供后续验证延迟退场。
  f.run('aud',118,'headcount',{kind:'in',quantity:18},'first');
  twoPauses(f,{start:120,hold1:130,resume1:210,trouble:220,repair:235,check:237,resume2:240});
  const turn=f.store.state().turns[0];

  // 安全停点规则用独立 held 现场验证：暂停中 complete 被拒（run-state），
  // 而带原因的 abort 可直接进入清场；两条路径都不会把未完成内容当成办结。
  const g=setUp();
  g.plan([slot('first',120),slot('second',300)]);
  g.open('first',100);
  g.ready('first',100);
  g.run('chief',120,'start',{},'first');
  g.run('tech',120,'cue',{cue:'lamp',action:'run'},'first');
  g.run('chief',126,'hold',{reason:'临停'},'first');
  g.fails(()=>g.run('chief',127,'end',{kind:'complete'},'first'),'run-state');
  const aborted=g.run('chief',128,'end',{kind:'abort',reason:'暂停中按终止安排清场'},'first');
  a.equal(aborted.status,'clearance');
  a.equal(g.store.state().turns[0].messages.at(-1)?.kind,'abort');
  g.store.close();

  // 恢复后只来得及把灯后的过渡办完；主段提示 screen（关键，时点15）还未到点。
  const overview=turnOverview(f.store.state(),'first',240);
  a.deepEqual(overview.pendingCritical,['screen']);
  // 临界判定：若硬把 screen 办完，实际表演须累计满 15 秒（墙钟最早 265），
  // 再加 12 秒最低清场 → 释放不早于 277；设备还要 5+5 秒撤换布置 → 287 才能再开门，
  // 已晚于 second 计划的 280 入场，完整段落加退场与撤换侵占了接班布置窗口。
  const stage=f.store.state().stages.find(s=>s.id==='hall')!;
  const earliestScreen=265;
  const releaseIfComplete=earliestScreen+stage.turnSeconds;
  a.equal(releaseIfComplete,277);
  a.ok(releaseIfComplete+10>slot('second',300).admission,'完整段落加退场与撤换已侵占接班布置');

  // 按已触发的终止安排清场：abort 必须记录原因，遗留关键提示保留在案。
  // 终止时刻压到 280，正好是 second 计划入场点，体现完整段落已无余量。
  f.run('chief',280,'end',{kind:'abort',reason:'两次暂停后临界，保退场与接班'},'first');
  const facts=reconcile(f.store.state(),'first',280);
  a.equal(facts.known.completion,'abort');
  a.deepEqual(facts.known.missingCritical,['screen']);
  a.equal(facts.timing.heldSeconds,100);
  a.equal(facts.timing.playingSeconds,60,'暂停的 100 秒不得当成已完成的场务，表演只累计实际在演的 60 秒');

  // 对外说明为“本场终止，请依次离场”，观众据此离场；办结说明不会误报为 completed。
  const view=nowShowing(f.store.state(),280);
  const card=view.slots.find(s=>s.id==='first')!;
  a.equal(card.state,'clearance');
  a.equal(card.notice?.text,'本场终止，请依次离场');
  a.equal(bulletinAudit(f.store.state(),1).consistent,true);

  // 观众离场晚于预计：285 才走空（晚于 second 计划的 280 入场）。
  // 人未走空时清场先被 occupants 拦截，且 second 因舞台仍被占无法开门。
  f.fails(()=>f.run('chief',282,'clear',{basis:'仍有观众'},'first'),'occupants');
  f.fails(()=>f.run('chief',283,'open',{slot:'second',programme:1}),'stage-occupied');
  f.run('aud',285,'headcount',{kind:'out',quantity:18},'first');
  // 人走空但最低清场 12 秒未满（280+12=292），turn-time 继续拦截。
  f.fails(()=>f.run('chief',291,'clear',{basis:'未满最低清场'},'first'),'turn-time');
  f.run('chief',292,'clear',{basis:'观众走空后满最低清场时长'},'first');

  // 设备 5+5 秒撤换布置 → second 最早 302 才能开门，晚于其原定 280 入场与 300 开演。
  f.fails(()=>f.run('chief',301,'open',{slot:'second',programme:1}),'device-reset');
  f.run('chief',302,'open',{slot:'second',programme:1});

  // 校准后场真正可占用时间：first 设备预留区间随实际清场推迟，撤换缓冲从实际释放起算。
  const ended=f.store.state().turns.find(v=>v.id==='first')!;
  const window=reservations(f.store.state(),ended.slot,ended)
    .filter(r=>r.kind==='device').map(r=>[r.resource,r.end] as const);
  for (const [resource,end] of window) {
    a.ok(end>=292+5,'设备撤换缓冲须从实际释放起算：'+resource);
  }
  const nextTurn=f.store.state().turns.find(v=>v.id==='second')!;
  a.equal(nextTurn.createdAt,302);
  a.equal(nowShowing(f.store.state(),302).slots.find(s=>s.id==='second')!.canEnter,true);
});

test('暂停时长不被记为表演：held 拦截提示，恢复后墙钟时点生效，表演与暂停分别统计',t=>{
  const f=twoShows();
  t.after(()=>f.store.close());
  // 开演 120，122 人工暂停到 200（78秒）；恢复后 305 设备故障再暂停到 400（95秒）。
  f.run('aud',118,'headcount',{kind:'in',quantity:6},'first');
  f.run('chief',120,'start',{},'first');
  f.run('tech',120,'cue',{cue:'lamp',action:'run'},'first');
  f.run('chief',122,'hold',{reason:'设备临检'},'first');
  f.run('chief',200,'resume',{},'first');
  f.run('tech',305,'trouble',{id:'beam2',device:'projector',basis:'投影异常'});
  f.run('chief',395,'repair',{id:'beam2',resolution:'复测正常'});
  f.run('tech',396,'check',{kind:'device',key:'projector'},'first');
  // 暂停期间提示一律被 run-state 拦截（复验后、恢复前的 held 当刻 397）。
  f.fails(()=>f.run('tech',397,'cue',{cue:'screen',action:'run'},'first'),'run-state');
  f.run('chief',400,'resume',{},'first');
  // 提示时点按墙钟（now - actualStart）判定：恢复后墙钟已远超 15，到点即可办。
  f.run('tech',408,'cue',{cue:'screen',action:'run'},'first');
  // reconcile 把暂停与实际表演严格分开：173 秒暂停不计入表演，
  // 表演只累计真正在演的 115 秒（开演到 408 共占台 288 秒，扣除 173 秒暂停）。
  const facts=reconcile(f.store.state(),'first',408);
  a.equal(facts.timing.heldSeconds,173);
  a.equal(facts.timing.playingSeconds,115);
  a.equal(facts.timing.occupiedSeconds,308,'占台从场次登记 100 起算，含入场准备与暂停');
  a.equal(facts.timing.overrun,0,'按实际表演口径未超节目时长 120 秒');
  const turn=f.store.state().turns[0];
  a.equal(turn.actualStart,120);
  a.equal(turn.resumptions.length,2);
  a.equal(turn.interruptions.length,2,'一次人工暂停加一次设备故障暂停');
});
