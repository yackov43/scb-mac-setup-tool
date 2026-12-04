import { readFileSync, writeFileSync, renameSync, rmSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import {ERRORS} from '../../src/update-control/domain.js';
import { installedVersion, installPackage } from '../setup-pilot/install-package.mjs';
import { fetchReleaseMeta, fetchPublicRelease, isNewerVersion, developerModeOffProfiles } from './lib.mjs';
import { acquireComponentLock, bindNativeMarker, nativeHeartbeat, nativeIdentity, nativeDirectoryScope, schedulerHealth, repairScheduler, allowedAction, approvedComponent } from './update-control.mjs';
import {collectRuntimeDiagnostics} from './runtime-diagnostics.mjs';
import {repairManagedChrome} from './managed-chrome-repair.mjs';

/** The setup tool updates itself from the same signed release as the extension: download, check the signed hash,
 * then swap the file the scheduler and the protocol handler start. The running copy finishes this run; the next run
 * is the new version. Windows renames a running executable, it only refuses to overwrite it. */
/** Regular files and folders of a ustar archive, with their modes. Links and anything outside prefix are skipped. */
export function untar(bytes,prefix=''){
  const out=[];let longName=null;
  for(let o=0;o+512<=bytes.length;){
    const h=bytes.subarray(o,o+512);if(h.every(b=>b===0))break;
    const str=(a,b)=>h.subarray(a,b).toString('utf8').replace(/\0.*$/s,'');
    const size=parseInt(str(124,136).trim()||'0',8),type=String.fromCharCode(h[156]||48),mode=parseInt(str(100,108).trim()||'644',8);
    let name=longName??((str(345,500)?str(345,500)+'/':'')+str(0,100));longName=null;
    const data=bytes.subarray(o+512,o+512+size);o+=512+Math.ceil(size/512)*512;
    if(type==='L'){longName=data.toString('utf8').replace(/\0.*$/s,'');continue;}
    name=name.replace(/^\.\//,'');if(!name.startsWith(prefix)||name.split('/').includes('..'))continue;
    if(type==='5')out.push({name:name.replace(/\/$/,''),dir:true,mode});else if(type==='0'||type==='\0')out.push({name,data:Buffer.from(data),mode});
  }
  return out;
}

export async function updateSetupTool({home,envelope,toolVersion,base,log=()=>{},deps={}}) {
  const d={approvedComponent,fetchImpl:fetch,platform:process.platform,arch:process.arch,apps:path.join(os.homedir(),'Applications'),execFileSync,realDarwin:process.platform==='darwin',...deps};
  if(!['win32','darwin'].includes(d.platform)||!envelope)return null;
  const mac=d.platform==='darwin',arch=d.arch==='arm64'?'arm64':'x64';
  let c;try{c=d.approvedComponent(envelope,mac?{component:'macos-setup',platform:'macos',architecture:arch}:{component:'windows-setup',platform:'windows',architecture:arch});}catch{return null;}
  if(!isNewerVersion(c.version,toolVersion))return null;
  const url=new URL(c.url,base);if(url.origin!==new URL(base).origin)throw Error('setup_origin_denied');
  const response=await d.fetchImpl(url,{redirect:'error'});if(!response.ok)throw Error('setup_download_failed');
  const bytes=Buffer.from(await response.arrayBuffer());
  if(createHash('sha256').update(bytes).digest('hex')!==c.sha256)throw Error('setup_hash_mismatch');
  if(mac){
    // The archive holds SunoCoverBotSetup.app; its Resources carry the core the LaunchAgent runs from the setup folder.
    const files=untar(gunzipSync(bytes),'SunoCoverBotSetup.app/'),core=files.find(f=>f.name.endsWith('/Contents/Resources/SunoCoverBotSetup-core'));
    if(!core)throw Error('setup_package_invalid');
    const app=path.join(d.apps,'SunoCoverBotSetup.app'),staged=app+'.next';rmSync(staged,{recursive:true,force:true});
    for(const f of files){const target=path.join(staged,f.name.slice('SunoCoverBotSetup.app'.length));if(f.dir){mkdirSync(target,{recursive:true});continue;}mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,f.data);chmodSync(target,f.mode&0o777);}
    const bin=path.join(home,'SunoCoverBotSetup-core'),binNext=bin+'.next',probeFile=path.join(home,'selftest-'+randomUUID()+'.json');
    rmSync(binNext,{force:true});
    writeFileSync(binNext,core.data);chmodSync(binNext,0o755);
    // Re-sign ad-hoc on macOS and prove the new binary actually launches BEFORE swapping over the working LaunchAgent core.
    if(d.realDarwin||deps.execFileSync){
      try{
        try{d.execFileSync('/usr/bin/xattr',['-cr',staged],{stdio:'ignore',timeout:10000});}catch{}
        try{d.execFileSync('/usr/bin/xattr',['-c',binNext],{stdio:'ignore',timeout:10000});}catch{}
        rmSync(path.join(staged,'Contents','_CodeSignature'),{recursive:true,force:true});
        d.execFileSync('/usr/bin/codesign',['--force','--deep','--sign','-',staged],{stdio:'ignore',timeout:20000});
        d.execFileSync('/usr/bin/codesign',['--force','--sign','-',binNext],{stdio:'ignore',timeout:20000});
        d.execFileSync('/usr/bin/codesign',['--verify','--strict',binNext],{stdio:'ignore',timeout:10000});
        d.execFileSync(binNext,['--selftest-file',probeFile],{stdio:'ignore',timeout:15000});
        const selfTest=JSON.parse(readFileSync(probeFile,'utf8'));
        if(selfTest?.tool!==c.version)throw Error('setup_selftest_version_mismatch');
      }catch(error){
        rmSync(staged,{recursive:true,force:true});rmSync(binNext,{force:true});rmSync(probeFile,{force:true});
        throw Error('setup_mac_verify_failed: '+String(error?.message||error));
      }finally{rmSync(probeFile,{force:true});}
    }
    rmSync(app+'.old',{recursive:true,force:true});if(existsSync(app))renameSync(app,app+'.old');renameSync(staged,app);
    if(existsSync(bin))renameSync(bin,bin+'.old');renameSync(binNext,bin);
    writeFileSync(path.join(home,'setup-version.json'),JSON.stringify({version:c.version,sha256:c.sha256}));
    log('update.log','setup tool '+toolVersion+' -> '+c.version+' installed; the next scheduled run starts it');
    return {from:toolVersion,to:c.version};
  }
  const exe=path.join(home,'SunoCoverBotSetup.exe'),next=exe+'.next',old=exe+'.old';
  writeFileSync(next,bytes);rmSync(old,{force:true});
  if(existsSync(exe))renameSync(exe,old);
  try{renameSync(next,exe);}catch(error){if(existsSync(old)&&!existsSync(exe))renameSync(old,exe);throw error;}
  writeFileSync(path.join(home,'setup-version.json'),JSON.stringify({version:c.version,sha256:c.sha256}));
  log('update.log','setup tool '+toolVersion+' -> '+c.version+' installed; the next scheduled run starts it');
  return {from:toolVersion,to:c.version};
}

/** Quiet update shared by Task Scheduler, LaunchAgent and the protocol handler. No onboarding/window code here. */
export async function managedUpdate({home,config,toolVersion,reloadChrome=true,log=()=>{},deps={}}) {
  const d={installedVersion,installPackage,fetchReleaseMeta,fetchPublicRelease,developerModeOffProfiles,acquireComponentLock,bindNativeMarker,nativeHeartbeat,nativeIdentity,nativeDirectoryScope,schedulerHealth,repairScheduler,allowedAction,approvedComponent,collectRuntimeDiagnostics,repairChrome:repairManagedChrome,...deps};
  const releaseLock=await d.acquireComponentLock(config.directory);
  const stateFile=path.join(home,'update-operation.json');let state={};
  const save=()=>{const tmp=stateFile+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(state),{mode:0o600});renameSync(tmp,stateFile);};
  let action=null;
  let diagnostics;
  const inspect=()=>{try{return d.collectRuntimeDiagnostics({directory:config.directory,userData:config.userData,installationId:d.nativeIdentity(home).installation_id});}catch{return null;}};
  const report=async(extra={})=>{
    if(!diagnostics)diagnostics=inspect();
    const scope=d.nativeDirectoryScope(home,config.directory);
    return d.nativeHeartbeat({home,base:config.base,report:{updater_version:toolVersion,installed_version:d.installedVersion(config.directory)||'',updater_health:d.schedulerHealth(home),...(diagnostics?{native_diagnostics:diagnostics}:{}),...(scope?{directory_scope:scope}:{}),...extra}});
  };
  const repairChrome=async version=>{
    if(!reloadChrome||!action||action.action!=='RETRY_UPDATE')return;
    const prior=state.chrome_repairs?.[action.operation_id];
    if(prior){
      if(prior.state!=='COMPLETED'){state.chrome_repairs[action.operation_id]={...prior,state:'FAILED',error:prior.error||'INSTALL_FAILED'};save();throw Error(prior.error||'INSTALL_FAILED');}
      return;
    }
    const result=await d.repairChrome({home,config,version,diagnostics,authorize:async()=>{
      await report({operation_id:action.operation_id,update_state:'INSTALLING'});
      if(state.counted_operation_id!==action.operation_id){state.attempts=(state.attempts||0)+1;state.counted_operation_id=action.operation_id;}
      state.chrome_repairs={...(state.chrome_repairs||{}),[action.operation_id]:{state:'STARTED',expires_at:action.expires_at}};save();
    }});
    if(!result?.ok){if(state.chrome_repairs?.[action.operation_id])state.chrome_repairs[action.operation_id]={...state.chrome_repairs[action.operation_id],state:'FAILED',error:result.reason};save();throw Error(result.reason||'INSTALL_FAILED');}
    if(result.attempted){state.chrome_repairs[action.operation_id].state='COMPLETED';diagnostics=null;save();}
    for(const [id,value]of Object.entries(state.chrome_repairs||{}))if(Date.parse(value.expires_at)<Date.now())delete state.chrome_repairs[id];
  };
  let selfUpdated=null;
  try{
    try{state=JSON.parse(readFileSync(stateFile,'utf8'));}catch{}
    diagnostics=inspect(); // Preserve pre-binding evidence in the first authenticated heartbeat.
    d.bindNativeMarker(home,config.directory);
    const identity=d.nativeIdentity(home);
    // Control plane unreachable, rate-limited or not yet enrolled: nothing was attempted. Without this the catch below
    // matched "CONTROL_HTTP_429" against /HTTP/, recorded DOWNLOAD_FAILED and pushed the local retry schedule out.
    let status;try{status=await report();}catch(error){log('update.log','control plane unavailable: '+String(error?.message||error));return {pending:true,state:'OFFLINE',reason:String(error?.message||'CONTROL_UNAVAILABLE')};}
    let meta=status?.target?d.approvedComponent(status.target.envelope):null;
    // The previous copy of the tool, kept until a new one has run once; then the tool keeps itself current.
    for(const stale of ['SunoCoverBotSetup.exe.old','SunoCoverBotSetup-core.old'])try{rmSync(path.join(home,stale),{force:true});}catch{}
    selfUpdated = await updateSetupTool({home,envelope:status?.target?.envelope,toolVersion,base:config.base,log,deps:d.setupTool}).catch(error=>{log('update.log','setup tool update deferred: '+String(error?.message||error));return null;});
    // A release signature is checked locally even if the server is authenticated.
    if(meta&&!meta.release_id)throw Error('release_not_approved');
    if(meta&&state.release_id!==meta.release_id)state={release_id:meta.release_id,attempts:0};
    for(const envelope of status?.actions||[]){
      const candidate=d.allowedAction(envelope,identity.installation_id,meta?.release_id||null);
      if(state.finished_operations?.[candidate.operation_id])continue;
      if(candidate.action==='RETRY_UPDATE'&&candidate.automatic!==false&&(state.attempts>=5||state.next_retry_at>Date.now()))return {pending:true,state:state.attempts>=5?'USER_ACTION_REQUIRED':'RETRY_SCHEDULED'};
      if(candidate.automatic===false&&state.last_manual_operation!==candidate.operation_id){state.attempts=0;state.next_retry_at=null;state.last_manual_operation=candidate.operation_id;save();}
      action=candidate;
      await report({operation_id:action.operation_id,action_result:'RECEIVED'});
      await report({operation_id:action.operation_id,action_result:'STARTED'});
      if(action.action==='REPAIR_SCHEDULER'){
        d.repairScheduler(home);
        if(d.schedulerHealth(home)!=='HEALTHY')throw Error(process.platform==='darwin'?'MAC_LAUNCHAGENT_FAILED':'UPDATER_NOT_REGISTERED');
        d.bindNativeMarker(home,config.directory,{registered:true});
      }
      if(['CHECK_STATUS','REPAIR_SCHEDULER'].includes(action.action)){
        await report({operation_id:action.operation_id,action_result:'COMPLETED'});
        state.finished_operations={...(state.finished_operations||{}),[action.operation_id]:action.expires_at};save();action=null;
      }
      break;
    }
    if(!meta)return {pending:true,state:'UNKNOWN',reason:'NO_ELIGIBLE_APPROVED_RELEASE'};
    if(!action)return {pending:true,state:'UPDATE_QUEUED'};
    const installed=d.installedVersion(config.directory);
    let diskBuild=null;try{diskBuild=JSON.parse(readFileSync(path.join(config.directory,'build-identity.json'),'utf8'));}catch{}
    if(installed===meta.version&&diskBuild?.build_sha===meta.build_sha&&diskBuild?.content_hash===meta.content_hash){
      if(status?.linked_runtime_active!==true)await repairChrome(meta.version);
      // Files are current. Independent runtime heartbeat decides whether Chrome is current.
      await report({update_state:'AWAITING_RUNTIME_RELOAD',...(action?{operation_id:action.operation_id,action_result:'COMPLETED'}:{})}).catch(()=>{});
      return {version:installed,changed:false,pending:true};
    }
    if(installed&&installed!==meta.version&&!isNewerVersion(meta.version,installed))throw Error('UNSUPPORTED_ACTION');
    // Chrome disables an unpacked extension that reloads with developer mode off, and a disabled extension never reports
    // again. Keep the working version running and say why, rather than install into a silent failure.
    // Measured 2026-11-22 on a real Mac: the tool lost read access to Chrome's profile folder, this call threw, and the
    // catch-all below recorded INSTALL_FAILED five times. Unreadable means developer mode is unknown: hold, say exactly why.
    let developerModeOff;
    try{developerModeOff=d.developerModeOffProfiles(config.directory,config.userData);}
    catch(error){
      if(status?.linked_runtime_active===true){
        log('update.log','Chrome profile folder unreadable ('+String(error?.code||error?.message||error)+'), but linked Chrome runtime is active on this directory — continuing update');
        developerModeOff=[];
      }else{
        log('update.log','update held: Chrome profile folder unreadable ('+String(error?.code||error?.message||error)+')');
        await report({update_state:'USER_ACTION_REQUIRED',last_error_code:'CHROME_PROFILE_UNREADABLE',...(action?{operation_id:action.operation_id,action_result:'FAILED'}:{})}).catch(()=>{});
        return {pending:true,state:'USER_ACTION_REQUIRED',reason:'CHROME_PROFILE_UNREADABLE'};
      }
    }
    if(developerModeOff.length){log('update.log','update held: Chrome developer mode is off in '+developerModeOff.join(', '));
      await report({update_state:'USER_ACTION_REQUIRED',last_error_code:'CHROME_PERMISSION_REQUIRED',...(action?{operation_id:action.operation_id,action_result:'FAILED'}:{})}).catch(()=>{});
      return {pending:true,state:'USER_ACTION_REQUIRED',reason:'CHROME_PERMISSION_REQUIRED',profiles:developerModeOff};}
    state.operation_id=action?.operation_id||state.operation_id||randomUUID();if(state.counted_operation_id!==state.operation_id){state.attempts=(state.attempts||0)+1;state.counted_operation_id=state.operation_id;}state.state='DOWNLOADING';state.next_retry_at=Date.now()+60000*2**Math.min(state.attempts,6);save();
    await report({operation_id:state.operation_id,update_state:'DOWNLOADING'}).catch(()=>{});
    const {release,bytes}=await d.fetchPublicRelease({base:config.base,key:config.key,meta});
    state.state='VERIFYING_PACKAGE';state.downloaded_version=release.version;save();
    await report({operation_id:state.operation_id,update_state:state.state,downloaded_version:release.version});
    state.state='INSTALLING';save();
    // Revalidate authorization after download, before writing files. A pause/revocation/changed release denies this phase.
    await report({operation_id:state.operation_id,update_state:state.state,downloaded_version:release.version});
    const result=d.installPackage(bytes,release,{key:config.key,directory:config.directory,previousVersion:installed,registered:d.schedulerHealth(home)==='HEALTHY'});
    d.bindNativeMarker(home,config.directory);diagnostics=null;state.state='AWAITING_RUNTIME_RELOAD';save();
    diagnostics=inspect();await repairChrome(release.version);
    await report({operation_id:state.operation_id,artifact_hash:meta.sha256,downloaded_version:release.version,update_state:state.state,...(action?{action_result:'COMPLETED'}:{})}).catch(()=>{});
    // The extension reads the signed target identity and reloads itself. A scheduled updater never restarts the user's browser.
    log('update.log','files installed; independent runtime heartbeat and bounded extension reload required');
    if(action)state.finished_operations={...(state.finished_operations||{}),[action.operation_id]:action.expires_at};
    for(const [id,expiry]of Object.entries(state.finished_operations||{}))if(Date.parse(expiry)<Date.now())delete state.finished_operations[id];
    state.error=null;state.next_retry_at=null;save();
    return {version:result.version,changed:true,pending:true,operation_id:state.operation_id};
  }catch(error){
    const text=String(error?.message||'');
    const code=ERRORS.has(text)?text:/sign|trust|approved/i.test(text)?'RELEASE_ARTIFACT_MISMATCH':/hash|sha256|checksum/i.test(text)?'HASH_MISMATCH':/download|fetch|HTTP/i.test(text)?'DOWNLOAD_FAILED':action?.action==='REPAIR_SCHEDULER'?(process.platform==='darwin'?'MAC_LAUNCHAGENT_FAILED':'UPDATER_NOT_REGISTERED'):'INSTALL_FAILED';
    state.error=code;state.state=['RELEASE_ARTIFACT_MISMATCH','UNSUPPORTED_ACTION'].includes(code)?'USER_ACTION_REQUIRED':state.attempts>=5?'FAILED':'RETRY_SCHEDULED';
    state.next_retry_at=Date.now()+Math.min(3600000,60000*2**Math.min(state.attempts||1,6))*(1+Math.random()*.25);save();
    await report({last_error_code:code,update_state:state.state,...(action?{operation_id:action.operation_id,action_result:'FAILED'}:{})}).catch(()=>{});
    log('update.log',code);throw error;
  }finally{
    await releaseLock();
    if(selfUpdated && !d.skipHandoff && ['win32','darwin'].includes(process.platform)){
      const bin=path.join(home,process.platform==='darwin'?'SunoCoverBotSetup-core':'SunoCoverBotSetup.exe');
      if(existsSync(bin)){
        try{
          const child=spawn(bin,['--update'],{detached:true,stdio:'ignore',windowsHide:true});
          child.unref();
          log('update.log','handed off immediately to setup tool '+selfUpdated.to);
        }catch(error){
          log('update.log','immediate handoff skipped: '+String(error?.message||error));
        }
      }
    }
  }
}
