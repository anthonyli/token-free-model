'use strict';

// The hosting channel and the publisher need not be the model developer.
const modelNamespaces=new Map([
  ['qwen','阿里云 Qwen'],['deepseek','DeepSeek'],['deepseek-ai','DeepSeek'],
  ['meta-llama','Meta'],['meta','Meta'],['google','Google'],['openai','OpenAI'],['anthropic','Anthropic'],
  ['recursive','Recursive'],['scaledown','ScaleDown'],['liquid','Liquid AI'],
  ['mistralai','Mistral AI'],['microsoft','Microsoft'],['nvidia','NVIDIA'],['x-ai','xAI'],
  ['z-ai','智谱 AI'],['moonshotai','月之暗面 Moonshot AI'],['minimax','MiniMax'],
  ['black-forest-labs','Black Forest Labs'],['cohere','Cohere'],
]);

function modelVendor(m) {
  if (m.detail.developer) return m.detail.developer;
  const slash=m.id.indexOf('/');
  let vendor;
  if (slash>0) {
    const namespace=m.id.slice(0,slash).toLowerCase().replace(/^~/,'');
    vendor=modelNamespaces.get(namespace);
  } else if (['agnes','agnes-cn'].includes(m.source.provider) && m.id.startsWith('agnes-')) {
    vendor='Agnes AI';
  }
  return vendor ? vendor+'（根据模型 ID 推断）' : '';
}

function showModelDetails(m) {
  const info=$('modelInfo'), list=element('dl'), detail=m.detail;
  function item(label,value) {
    if (!value) return;
    const field=element('dd');
    field.append(value);
    list.append(element('dt',label),field);
  }
  info.replaceChildren();
  if (detail.name) info.append(element('h3',detail.name));
  item('调用名',element('code',m.source.provider+'/'+m.id));
  item('厂商',modelVendor(m)||'未提供');
  item('发布方',detail.publisher);
  item('接入渠道',lookup(m.source.provider).name);
  const price=findSource(m.source.provider)?.priceStatus;
  if (price) item('价格核对',priceStamp(price.checkedAt));
  for (const check of m.checks??[]) {
    item(outputs[check.type]+'实测',resultLabels[check.status]+' · '+resultSummary(check));
  }
  const modalities=types=>Object.keys(outputs).filter(t=>t!=='unknown' && types?.includes(t)).map(t=>outputs[t]).join('、');
  item('输入类型',modalities(m.inputs));
  item('输出类型',modalities(m.types));
  const tokens=count=>count && count.toLocaleString('zh-CN')+' tokens';
  item('上下文窗口',tokens(detail.context));
  item('最大输出',tokens(detail.maxOutput));
  const features={tools:'工具调用',json:'JSON 输出',reasoning:'推理'};
  for (const supported of [true,false]) {
    const names=Object.keys(features).filter(key=>detail[key]===supported).map(key=>features[key]);
    item(supported?'支持':'不支持',names.join('、'));
  }
  item('参数量',detail.parameters);
  item('量化方式',detail.quantization);
  item('许可证',detail.license);
  info.append(list);
  if (detail.description) info.append(element('p',detail.description));
  $('modelDetails').dataset.model=m.source.provider+'/'+m.id;
  motion.open($('modelDetails'));
  info.scrollTop=0;
}
