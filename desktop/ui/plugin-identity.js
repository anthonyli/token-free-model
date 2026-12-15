'use strict';

// The name identifies the service a plugin targets, never its publisher.
// Only bundled assets are allowed here. A catalog response cannot supply a URL.
const pluginIdentity=(()=>{
  const brands=new Map();
  function register(asset,aliases='',surface='paper') {
    const id=asset.replace(/-color$/,'');
    for (const name of [id,...aliases.split(' ').filter(Boolean)]) brands.set(name,{asset,surface});
  }
  register('workbuddy-color','workbuddy-ai');
  register('cline');
  register('elevenlabs','','ink');
  register('v0','vercel-v0','ink');
  register('agnesai','agnes');
  register('githubcopilot','copilot github-copilot','ink');
  register('doubao-color','doubaowork');
  register('gemini-color','geminicli');
  register('kimi-color');
  register('opencode','zen-free','ink');
  register('zai','zcode','ink');
  register('qoder-color');
  register('devin-color');
  register('grok','','ink');
  register('commandcode');
  register('xiaomimimo','mimo super-xiaoai');
  register('cursor');
  register('kiro-color','','full');
  register('minimax-color');
  register('trae-color','','night');
  register('sensenova-color','raccoon xiaohuanxiong');
  register('googlecloud-color','gcp-ai');
  register('stepfun-color','stepcode');
  register('cloudflare-color');
  register('openai','chatgpt chatgptweb2api');
  register('bedrock-color','aws-bedrock');
  register('aws-color','amazon-quick');
  register('tabbit-color');
  register('antigravity-color','agy');
  register('mistral-color','mistralvibe2api');
  register('junie-color');
  register('qwen-color','qwenwork');
  register('baidu-color','comate');
  register('codebuddy-color');
  register('kilocode','kilo');
  register('search1api-color');
  register('searchapi');
  register('comfyui-color');
  register('deepseek-color','deepseekweb2api');
  register('claude-color','claudeweb2api');
  register('claudecode-color','claude-code');
  register('codex-color');
  register('notion');
  register('rsshub-color');
  register('sub2api-color');
  register('amdradeoncloud-color','amd-cloud');
  register('vllm-color');
  register('openclaw-color');
  register('openrouter-color','','night');
  register('ollama');
  register('huggingface-color');
  register('groq','','coral');
  register('perplexity-color');
  register('nvidia-color');
  register('coze');
  register('yuanbao-color');
  register('hunyuan-color','txhy hy-translate');
  register('windsurf');
  register('google-color');
  register('github');
  register('colab-color');
  register('vertexai-color','vertex');
  register('modelscope-color','msmoli');
  register('volcengine-color','ark');
  register('alibaba-color');
  register('iflytekcloud-color','xfyun loomy loomywork astudio');
  register('huawei-color','deveco');
  register('huaweicloud-color','officeace codearts');
  register('tencentcloud-color','cloudbase');
  register('internlm-color','inkstone');
  register('nousresearch','nous');
  register('bilibili-color');
  register('amp-color');
  register('venice-color');
  register('newapi-color');
  register('zenmux','','ink');
  register('pollinations');
  register('qiniu-color');
  register('fishaudio');

  function brand(name) {
    const slug=name.toLowerCase().split('/').pop().replace(/^(?:magpie-|opencode-|plugin-|agent-|page-|tools-|middleware-|gateway-|provider-)+/,'');
    // Match complete leading tokens, including multi-word service names.
    let key=slug;
    while (key) {
      if (brands.has(key)) return brands.get(key);
      const end=key.lastIndexOf('-');
      if (end<0) break;
      key=key.slice(0,end);
    }
  }
  const categories={
    provider:['cloud','sky'],agent:['bot','violet'],tools:['tools','mint'],
    page:['window','blue'],middleware:['layers','amber'],unknown:['plug','slate']
  };
  const symbols=[
    [/usage|quota|pricing|统计|用量|额度|费率/i,'chart','mint'],
    [/search|搜索|检索/i,'search','sky'],
    [/memory|history|context|记忆|上下文/i,'memory','violet'],
    [/compress|squeeze|压缩/i,'compress','amber'],
    [/privacy|guard|fingerprint|安全|隐私/i,'shield','mint'],
    [/translate|翻译/i,'translate','blue'],
    [/picture|image|video|图片|绘图|生图/i,'image','violet'],
    [/audio|voice|tts|music|语音|音乐/i,'sound','coral'],
    [/prompt|template|提示词/i,'prompt','amber'],
    [/sync|retry|reload|同步/i,'refresh','mint'],
    [/switch|切换/i,'switch','sky'],
    [/account|账号|账户/i,'account','blue'],
    [/time|daily|calendar|schedule|定时|日报/i,'calendar','coral'],
    [/code|coding|编程/i,'terminal','blue'],
    [/chat|conversation|对话/i,'chat','coral'],
    [/proxy|route|bridge|网关|代理/i,'routes','violet'],
    [/token|auth|login|登录/i,'key','amber']
  ];
  function logo(pkg) {
    const tile=element('span','','mark pluginLogo');
    tile.setAttribute('aria-hidden','true');
    const service=brand(pkg.name);
    if (service) {
      const img=document.createElement('img');
      img.alt='';
      img.src='marks/'+service.asset+'.svg';
      tile.dataset.surface=service.surface;
      tile.append(img);
    } else {
      const key=(pkg.displayName||pkg.name).split('/').pop().replace(/^opencode-/,'');
      const match=symbols.find(([pattern])=>pattern.test(key));
      const [glyph,tone]=match?match.slice(1):categories[pkg.kind]??categories.unknown;
      tile.dataset.tone=tone;
      tile.append(icon(glyph));
    }
    return tile;
  }

  const topics=[
    [/\bOAuth(?:2(?:\.0)?)?\b/i,'OAuth'],
    [/浏览器.{0,5}(?:登录|授权)|browser (?:sign.in|login)|sign in .{0,30}in a browser/i,'浏览器登录'],
    [/设备码?登录|device (?:code|login|sign.in)/i,'设备登录'],
    [/\bAPI[ _-]?keys?\b|API 密钥/i,'API Key'],
    [/官方 Platform API/i,'Platform API'],
    [/多账号|多账户|multi.account/i,'多账号'],
    [/短信验证码/i,'短信验证'],
    [/桌面端|桌面应用|desktop session/i,'桌面端'],
    [/网页版|web session/i,'网页版'],
    [/国内版|国内站|中国版/i,'国内版'],
    [/国际版|国际站/i,'国际版'],
    [/流式|\bstreaming\b/i,'流式响应'],
    [/工具调用|tool call/i,'工具调用'],
    [/\bACP\b/i,'ACP'],
    [/\bCLI\b/i,'CLI'],
    [/语音合成|\bTTS\b/i,'语音合成'],
    [/多模态|multimodal/i,'多模态'],
    [/图像生成|生成图片|生图|image generation/i,'图像生成'],
    [/搜索|\bsearch\b/i,'搜索'],
    [/上下文|\bcontext\b/i,'上下文'],
    [/\bMCP\b/i,'MCP'],
    [/额度|用量|\bquota\b/i,'用量'],
    [/翻译|translat/i,'翻译'],
    [/调度|路由|routing/i,'路由'],
    [/记忆|memory/i,'记忆'],
    [/提示词|\bprompt/i,'提示词'],
    [/编程|\bcoding\b/i,'编程'],
    [/签到|check.in/i,'签到'],
    [/压缩|compress/i,'压缩'],
    [/反向代理|反代|reverse proxy/i,'反向代理'],
    [/桥接|\bbridge\b/i,'桥接'],
    [/多平台|跨平台|cross.platform/i,'跨平台'],
    [/看板|dashboard/i,'看板'],
    [/监控|monitoring/i,'监控'],
    [/\bskills?\b/i,'Skills'],
    [/定时|排程|scheduled/i,'定时任务'],
    [/同步|\bsync\b/i,'同步'],
    [/实验性|experimental/i,'实验性']
  ];
  const cache=new WeakMap();
  function labels(pkg) {
    if (cache.has(pkg)) return cache.get(pkg);
    // Registry keywords are often just provider IDs. Keep those in search
    // and the expanded metadata, and reserve badges for readable topics.
    const text=[pkg.description,pkg.searchText].join(' ')
      .replace(/(?:无需|不需要|无须|免填|不支持|without|no)\s*(?:API[ _-]?(?:key|密钥)|OAuth|工具调用|流式|浏览器登录)/gi,'');
    const labels=topics.filter(([pattern])=>pattern.test(text)).map(([,label])=>label);
    cache.set(pkg,labels);
    return labels;
  }
  return {logo,labels};
})();
