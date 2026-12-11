import {test} from 'node:test';
import assert from 'node:assert/strict';
import {renderPipelineReviewReport,renderProjectReviewReport,pipelineReviewView} from '../../lib/project-review-report.js';
import {pipelineCheckNotification} from '../../lib/pipeline-notification.js';
import {pipelineDiagnostics} from '../../lib/notification-diagnostics.js';

function input(){return {summary:{run:{project:'ui-test',stage:'ci',tool:'gate@test',commitSha:'a'.repeat(40),startedAt:'2026-10-26T01:00:00Z',durationMs:2300,trace:{branch:'test',commits:[{author:{name:'Git作者'},subject:'fix: 复检'}]}},decision:{status:'invalid',reasons:[]},checks:[{checkId:'FE-KIT',status:'invalid',durationMs:30,reason:'实际错误 <script>bad</script>'}],findings:Array.from({length:102},(_,i)=>({fingerprint:i.toString(16).padStart(64,'0'),dimension:'coding',severity:i===0?'error':'warning',ruleId:'R/'+i,file:'src/a.ts',line:i+1,message:'发现'+i}))},presentation:{buildUrl:'https://jenkins.example.invalid/job/pilot/12/',pipelineLabel:'pilot · #12',submitterName:'执行人甲',technicalManagerName:'经理乙',observations:{previousBuild:'11',added:0,notSeen:3,remaining:102,observationOnly:true,repaired:null,closed:false,complete:false}}};}
test('结果优先、长列表分组展开，九维与全部发现保留；不依赖脚本或外部资源',()=>{
 const x=input(),before=JSON.stringify(x),html=renderPipelineReviewReport(x);
 assert(html.indexOf('为什么没有放行')<html.indexOf('九维证据与完整问题'));
 assert.match(html,/执行人甲/);assert.match(html,/经理乙/);assert.match(html,/新增 0/);assert.match(html,/本轮不再检出 3/);assert.match(html,/仍有检查失效/);
 assert.match(html,/第 101–102 项 \/ 共 102 项/);assert.equal((html.match(/class="issue" data-risk=/g)||[]).length,102);
 assert.match(html,/id="execution-log"/);assert.match(html,/FE-KIT · 30 毫秒/);assert.match(html,/实际错误 &lt;script&gt;bad&lt;\/script&gt;/);
 assert.match(html,/https:\/\/jenkins.example.invalid\/job\/pilot\/12\/console/);
 assert.doesNotMatch(html,/<script\b|<iframe\b|<form\b|src="https?:/i);assert.equal(JSON.stringify(x),before);
 delete x.presentation.submitterName;assert.match(renderPipelineReviewReport(x),/认证执行人未提供/);
 assert.doesNotMatch(renderPipelineReviewReport(x),/执行人 <b>Git作者/);
 x.presentation.observations.repaired=3;assert.throws(()=>renderPipelineReviewReport(x),/未核验/);
});
test('日志按钮定位本轮已验证报告的重点日志，不接受别轮控制台',()=>{
 const x=input();x.presentation={...x.presentation,reportUrl:'https://jenkins.example.invalid/job/pilot/12/wl-quality/ui-test/ci/id/index.html',logUrl:'https://jenkins.example.invalid/job/pilot/12/console',logView:'report-summary',approvedBranch:'test',validationBranch:true,submitterId:'a'};
 const config={projects:{'ui-test':{technicalManager:'b'}},people:{a:{name:'甲',feishu:{idType:'user_id',id:'a'}},b:{name:'乙',feishu:{idType:'user_id',id:'b'}}}};
 const card=pipelineCheckNotification(x,config);const buttons=card.payload.card.body.elements.find(e=>e.tag==='column_set'&&e.columns.length===2);
 assert.equal(buttons.columns[1].elements[0].behaviors[0].default_url,x.presentation.reportUrl+'#execution-log');
 x.presentation.logUrl='https://jenkins.example.invalid/job/pilot/11/console';assert.throws(()=>pipelineCheckNotification(x,config),/同一次/);
 x.presentation.buildUrl='javascript:alert(1)';assert.throws(()=>renderPipelineReviewReport(x),/当前Jenkins/);
});
test('检查原始原因与门禁包装原因不重复展示，不吞掉独立的额外阻断项',()=>{
 const s=input().summary;s.checks[0].reason='字典重复';s.decision.reasons=['检查失效: FE-KIT — 字典重复','Review 还没有通过'];
 const d=pipelineDiagnostics(s);assert.equal(d.length,2);assert.equal(d.filter(x=>x.reason.includes('字典重复')).length,1);assert.match(d[1].reason,/Review/);
});
test('原生UI与交互维度别名准确归入九维UI，未知维度继续保留',()=>{
 const x=input();x.summary.findings=[{dimension:'UI与交互',severity:'warning',file:'src/a.vue',ruleId:'UI/ONE',message:'交互问题'},{dimension:'未知维度',severity:'error',file:'src/b.vue',ruleId:'OTHER',message:'需归类'}];
 const v=pipelineReviewView(x);assert.equal(v.rows.find(d=>d.id==='ui').items.length,1);assert.equal(v.unclassified.length,1);
});
test('发布概览模拟 8,002 项发现和 300 项检查，保留精确风险/九维总数且只渲染高优先样例',()=>{
 const x=input(),long='&<\'"'.repeat(400),bytes=value=>Buffer.byteLength(value,'utf8');
 x.summary.findings=Array.from({length:8000},(_,i)=>({fingerprint:`item-${i}`,dimension:'coding',severity:'warning',ruleId:`W/${i}`,
   file:`src/long/${i}/${long}.ts`,line:i+1,message:`较长警告 ${i} ${long}`,suggestion:long,
   occurrences:Array.from({length:11},(_,j)=>({line:j+1})),relatedLocations:Array.from({length:8},(_,j)=>({line:j+1,file:`src/${long}.ts`}))}));
 x.summary.findings.push({fingerprint:'blocker-tail',dimension:'coding',severity:'blocker',ruleId:'BLOCKER',message:'最后一项极高问题排在首位'},
   {fingerprint:'unclassified-tail',dimension:'unknown',severity:'error',ruleId:'ERROR',message:'需归类的严重发现'});
 x.summary.checks=Array.from({length:300},(_,i)=>({checkId:`fixture-check-${i}`,status:i>=270?'invalid':'ok',durationMs:30,reason:long}));
 x.presentation.changeFindings=[...x.summary.findings];
 const before=JSON.stringify(x),html=renderPipelineReviewReport(x,{publicationOverview:true});
 assert(bytes(html)<=256*1024,`overview ${bytes(html)} bytes`);
 assert.match(html,/class="metric warning"[^>]*><span>警告<\/span><b>8000<\/b>/);
 assert.match(html,/id="dimension-coding"[^\n]+8001 项发现/);
 assert.match(html,/待归类发现 <small>1 项/);
 assert.match(html,/展示 12\/8002 项/);
 assert.match(html,/展示前 5 项/);
 assert(html.indexOf('最后一项极高问题排在首位')<html.indexOf('需归类的严重发现'));
 assert.doesNotMatch(html,/较长警告 7999/);
 assert.equal((html.match(/class="finding-preview issue-card"/g)||[]).length,17);
 assert.match(html,/href="quality-summary\.json">本轮完整原始证据/);
 assert.equal((html.match(/id="issues"/g)||[]).length,1);
 assert.match(html,/id="execution-log"/);
 assert.match(html,/共 300 项检查/);
 assert.match(html,/展开检查记录（20\/300 项）/);
 assert.match(html,/fixture-check-270 · 30 毫秒/);
 assert.doesNotMatch(html,/fixture-check-299/);
 assert.match(html,/https:\/\/jenkins.example.invalid\/job\/pilot\/12\/console/);
 assert.doesNotMatch(html,/<script\b|<iframe\b|<form\b|src="https?:/i);
 assert.equal(JSON.stringify(x),before);
});
test('规模较小仍能进入全部线上证据，本地报告继续显示完整问题',()=>{
 const x=input();x.summary.findings=x.summary.findings.slice(0,2);
 const ci=renderPipelineReviewReport(x,{publicationOverview:true});
 assert.match(ci,/本轮完整原始证据（JSON）/);
 assert.match(ci,/展示 2\/2 项/);
 x.summary.run.stage='local-hook';
 const local=renderProjectReviewReport(x,{publicationOverview:true});
 assert.doesNotMatch(local,/href="quality-summary\.json"/);
 assert.equal((local.match(/class="issue" data-risk=/g)||[]).length,2);
});
