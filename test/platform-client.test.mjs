import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { listPlatforms } from '../host/platforms/index.js';

async function loadClient() {
  let api, state, overview, filter='all';
  const React={
    Fragment:'fragment',
    createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),
    useEffect:()=>{},
    useState:(initial)=>{
      if(initial && typeof initial==='object' && 'platform' in initial) {
        state ||= {...initial,phase:'ready',platforms:listPlatforms(),providers:[{id:'sellersprite',label:'Sellersprite'},{id:'sellersprite-web',label:'Amazon Web'},{id:'trendyol-web',label:'Trendyol Web'},{id:'sorftime',label:'Sorftime'}]};
        return [state,(fn)=>{state=typeof fn==='function'?fn(state):fn;}];
      }
      if(initial && typeof initial==='object' && 'data' in initial) return [{...initial,phase:'ready',data:overview},()=>{}];
      if(initial==='all') return [filter,(v)=>{filter=v;}];
      return [initial,()=>{}];
    },
  };
  const source=(await readFile(new URL('../client.js',import.meta.url),'utf8')).replace('return { name: PLUGIN, inject:', "i18n = createI18n({locale:{bind:()=>key=>({'runs.site':'站点 {site}','runs.productSelection':'单品筛选'}[key]||key)}}); return { testApi: { SettingsPage, Panel, RunRow, ProviderNotice, findProvider, groupRunsByCategory }, name: PLUGIN, inject:");
  runInNewContext(source,{window:{__ModuleLoader__:{load:({factory})=>{api=factory(()=>React).testApi;}}},document:{baseURI:'http://127.0.0.1:55484/'},URL,console,AbortController,setTimeout,clearTimeout});
  return {api,getState:()=>state,setOverview:(v)=>{overview=v;}};
}
function nodes(tree){return tree && typeof tree==='object'?[tree,...(tree.children||[]).flatMap(nodes)]:[];}
const byId=(tree,id)=>nodes(tree).find(n=>n.props.id===id);

test('client settings 只暴露 Amazon 站点与卖家精灵数据源，没有平台切换',async()=>{
  const {api,getState}=await loadClient();
  const view=api.SettingsPage();
  assert.ok(byId(view,'amz-key'));
  assert.equal(getState().platform,'amazon');assert.equal(getState().marketplace,'US');
  assert.equal(byId(view,'research-platform'),undefined,'插件只做 Amazon，设置页不再有平台切换');
  assert.deepEqual(Array.from(byId(view,'amz-marketplace').props.options,o=>o.value),['US','UK','DE','FR','IT','ES','CA','JP','MX','AU','IN','AE','BR']);
  assert.deepEqual(Array.from(byId(view,'research-provider').props.options,o=>o.value),['sellersprite','sellersprite-web']);
  byId(view,'research-provider').props.onChange({target:{value:'sellersprite-web'}});
  assert.equal(getState().provider,'sellersprite-web');
  assert.equal(byId(api.SettingsPage(),'amz-key'),undefined,'网页链路不需要密钥');
});

test('client groups runs into collapsible first- and second-level categories',async()=>{
  const {api}=await loadClient();
  const groups=api.groupRunsByCategory([
    {runId:'locks',title:'Cabinet Locks (橱柜锁)',kind:'category'},
    {runId:'edge',title:'Edge & Corner Guards',kind:'category'},
    {runId:'hardware',title:'Cabinet Hardware (橱柜硬件)',kind:'category'},
    {runId:'tk',title:'vibedor · tiktok-shop',kind:'selection'},
  ]);
  assert.equal(groups[0].label,'Baby Products');
  assert.equal(groups[0].count,2);
  assert.equal(groups[0].children[0].label,'Safety');
  assert.deepEqual(Array.from(groups[0].children[0].runs,r=>r.runId),['locks','edge']);
  assert.equal(groups[1].label,'Tools & Home Improvement');
  assert.equal(groups[1].children[0].label,'Hardware');
  assert.equal(groups[2].label,'单品筛选');
  assert.equal(groups[2].children[0].label,'tiktok-shop');
});

test('client history 不再做平台筛选，历史运行全部保留并按 Amazon 展示',async()=>{
  const {api,setOverview}=await loadClient();
  const overview={config:{platform:'amazon',provider:'sellersprite'},platforms:listPlatforms(),providers:[{id:'sellersprite',label:'卖家精灵'},{id:'sellersprite-web',label:'Amazon Web'}],runs:[{runId:'old'},{runId:'us',platform:'amazon',site:'US'},{runId:'uk',platform:'amazon',site:'UK'}]};
  setOverview(overview);
  assert.equal(api.findProvider(overview).id,'sellersprite');
  const view=api.Panel();
  const list=nodes(view).find(n=>n.type?.name==='RunList').props.runs;
  assert.deepEqual(Array.from(list,r=>r.runId),['old','us','uk']);
  assert.equal(byId(view,'research-history-platform'),undefined,'单平台下不应再有平台筛选器');
  assert.equal(list.length,3);
  const row=api.RunRow({run:{runId:'uk',platform:'amazon',site:'UK'},platforms:listPlatforms()});
  assert.ok(JSON.stringify(row).includes('Amazon · '));
});
