// 生成最小的 app.asar：头部格式与 Electron 相同，文件内容依次排在头部之后。
function asar(files) {
  const header = {files:{}}, bodies = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.from(value);
    header.files[name] = {size:data.length, offset:String(offset)};
    bodies.push(data);
    offset += data.length;
  }
  const json = Buffer.from(JSON.stringify(header)), padded = Math.ceil(json.length / 4) * 4;
  const pickle = Buffer.alloc(8 + padded);
  pickle.writeUInt32LE(4 + padded, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([size, pickle, ...bodies]);
}

module.exports = {asar};
