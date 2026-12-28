import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {verifyUpdateSignature} from './updater-signatures.mjs';
const version=JSON.parse(fs.readFileSync('package.json','utf8')).version;
const platforms=['windows-x64'];
const packages=['setup.exe','portable.zip'].map(suffix=>`MeHome-v${version}-windows-x64-${suffix}`);
const legacyPackages=['setup.exe','portable.zip'].map(suffix=>`MiHome-win-v${version}-windows-x64-${suffix}`);
const expectedFiles=new Set([...packages,...legacyPackages].flatMap(file=>[file,file+'.sig']));
const output=path.resolve('release-assets');fs.mkdirSync(output,{recursive:true});
const artifacts=[];
for(const platform of platforms){
 const folder=path.resolve('artifacts',platform),build=JSON.parse(fs.readFileSync(path.join(folder,'build.json'),'utf8'));
 if(build.version!==version||build.platform!==platform||build.commit!==process.env.GITHUB_SHA||build.artifacts.length!==8) throw Error(`Invalid build manifest: ${platform}.`);
 for(const record of build.artifacts){
  if(path.basename(record.file)!==record.file||!expectedFiles.has(record.file)) throw Error('Invalid artifact name.');
  const source=path.join(folder,record.file),bytes=fs.readFileSync(source);
  if(bytes.length!==record.bytes||createHash('sha256').update(bytes).digest('hex')!==record.sha256) throw Error(`Artifact mismatch: ${record.file}.`);
  fs.copyFileSync(source,path.join(output,record.file));artifacts.push({...record,platform});
 }
}
if(artifacts.length!==8||new Set(artifacts.map(a=>a.file)).size!==8) throw Error('Incomplete or duplicated Windows release.');
const manifestFor=(list)=>{
 const platforms={};
 for(const [index,file] of list.entries()){
  const signature=fs.readFileSync(path.join(output,file+'.sig'),'utf8').trim();
  verifyUpdateSignature(path.join(output,file),signature,version);
  platforms[index===0?'windows-x86_64':'windows-x86_64-portable']={url:`https://github.com/chuYL666/MiHome-win/releases/download/v${version}/${file}`,signature};
 }
 return platforms;
};
const changelog=fs.readFileSync('CHANGELOG.md','utf8');
const notes=changelog.split(/^## /m).find(section=>section.startsWith(version)||section.startsWith(`[${version}]`))?.trim().slice(0,16000)??`MeHome ${version}`;
const pubDate=new Date().toISOString();
// 新版客户端读 latest-mehome.json；latest.json 保留旧命名给 1.8.3 及更早的客户端。
fs.writeFileSync(path.join(output,'latest.json'),JSON.stringify({version,notes,pub_date:pubDate,platforms:manifestFor(legacyPackages)},null,2)+'\n');
fs.writeFileSync(path.join(output,'latest-mehome.json'),JSON.stringify({version,notes,pub_date:pubDate,platforms:manifestFor(packages)},null,2)+'\n');
artifacts.sort((a,b)=>a.file.localeCompare(b.file,'en'));
fs.writeFileSync(path.join(output,'SHA256SUMS'),artifacts.map(a=>`${a.sha256}  ${a.file}`).join('\n')+'\n');
fs.writeFileSync(path.join(output,'SHA256.json'),JSON.stringify({version,commit:process.env.GITHUB_SHA,artifacts},null,2)+'\n');
console.log('Verified four signed Windows x64 packages (new and legacy names) and generated both updater manifests.');
