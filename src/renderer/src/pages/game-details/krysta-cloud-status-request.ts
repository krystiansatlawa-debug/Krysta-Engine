// Share one in-flight status query between the header and cloud details.
// Do not persist the status across account changes or completed requests.
type CloudStatus=Awaited<ReturnType<typeof window.electron.krystaCloudIndicator>>;
const pending=new Map<string,Promise<CloudStatus>>();
export function getSharedCloudStatus(shop:string,id:string):Promise<CloudStatus>{
  const key=JSON.stringify([shop,id]);
  const existing=pending.get(key);
  if(existing)return existing;
  const request=window.electron.krystaCloudIndicator(shop,id).finally(()=>{
    if(pending.get(key)===request)pending.delete(key);
  });
  pending.set(key,request);
  return request;
}
export function equalCloudStatus(a:CloudStatus|null|undefined,b:CloudStatus):boolean{
  return !!a&&a.provider===b.provider&&a.state===b.state&&a.at===b.at&&a.reason===b.reason;
}
