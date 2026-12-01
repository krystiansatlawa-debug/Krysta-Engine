import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { discoverExtraSaveLocations } from "./krysta-extra-save-locations.js";

test("discovers Save Games next to the executable, without collecting settings and other games", async () => {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"krysta-saves-"));
  const root=await fs.realpath(temp);
  try{
    const game=path.join(root,"Vice City");
    const saves=path.join(game,"Save Games");
    await fs.mkdir(saves,{recursive:true});
    const exe=path.join(game,"gta-vc.exe");
    const save=path.join(saves,"GTAVCsf1.b");
    await fs.writeFile(exe,"");
    await fs.writeFile(save,"save");
    await fs.writeFile(path.join(saves,"settings.ini"),"ignore");
    await fs.mkdir(path.join(root,"Other Game","Save Games"),{recursive:true});
    await fs.writeFile(path.join(root,"Other Game","Save Games","slot.sav"),"other");
    assert.deepEqual(await discoverExtraSaveLocations({title:"Grand Theft Auto: Vice City",executablePath:exe}),[save]);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("classic and Definitive Edition save locations stay separate",async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"krysta-vice-"));
  const root=await fs.realpath(temp);
  try{
    const classic=path.join(root,"GTA Vice City User Files");
    const definitive=path.join(root,"Rockstar Games","GTA Vice City Definitive Edition","Profiles","ABC12345");
    await fs.mkdir(classic,{recursive:true});
    await fs.mkdir(definitive,{recursive:true});
    const oldSave=path.join(classic,"GTAVCsf1.b"),newSave=path.join(definitive,"GTAVCsf2.b");
    await fs.writeFile(oldSave,"old");
    await fs.writeFile(newSave,"new");
    await fs.writeFile(path.join(classic,"gta_vc.set"),"config");
    assert.deepEqual(await discoverExtraSaveLocations({title:"GTA Vice City",documentsDir:root}),[oldSave]);
    assert.deepEqual(await discoverExtraSaveLocations({title:"Grand Theft Auto: Vice City – The Definitive Edition",documentsDir:root}),[newSave]);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("temporary ancestor does not hide saves, but internal cache and logs remain excluded", async () => {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"krysta-root-scope-"));
  const root=await fs.realpath(temp);
  try {
    const documents=path.join(root,"Temp");
    const saves=path.join(documents,"Rockstar Games","GTA Vice City Definitive Edition","SaveGames");
    await fs.mkdir(path.join(saves,"cache"),{recursive:true});
    await fs.mkdir(path.join(saves,"logs"),{recursive:true});
    const save=path.join(saves,"slot.sav");
    await fs.writeFile(save,"save");
    await fs.writeFile(path.join(saves,"cache","slot.sav"),"cache");
    await fs.writeFile(path.join(saves,"logs","slot.sav"),"log");
    assert.deepEqual(await discoverExtraSaveLocations({title:"GTA Vice City Definitive Edition",documentsDir:documents}),[save]);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
