// 服务启动：物理关系（layout/segments）、单位（Pa/kPa）、校时偏移分字段配置，互不混同。
// 设备替身可分别运行在不同终端，配置里为探头、门禁、批次终端分别给出 TCP 地址。
//
// 用法：
//   node src/server.mjs --port 8080
//   node src/server.mjs --config config.json   // 可选：预置各设备 peer 地址

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createApp } from './lib/app.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) args[token.slice(2)] = argv[i + 1];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const port = Number(args.port ?? process.env.PORT ?? 8080);
  let layout = null;
  let config = null;

  if (args.config) {
    config = JSON.parse(await readFile(args.config, 'utf8'));
    layout = config.layout ?? null;
  }
  if (args.layout) {
    // 也可直接传入资料文件，仅取其中物理关系
    const data = JSON.parse(await readFile(args.layout, 'utf8'));
    layout = data.layout;
  }

  const app = createApp({ layout });
  app.config = config;

  app.server.listen(port, '127.0.0.1', () => {
    console.log(JSON.stringify({
      service: 'cleanroom-pressure-release',
      url: `http://127.0.0.1:${app.server.address().port}`,
      configuredPeers: app.config?.peers ? Object.keys(app.config.peers) : [],
      note: '先 POST /shift/open 开班，再接入探头/门禁/批次终端',
    }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
