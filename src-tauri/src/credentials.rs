// Store only the Hydra refresh token in Windows Credential Manager.
// The service name differs from the original Electron profile and from staging.
type Result<T>=std::result::Result<T,String>;
pub struct Credentials{
    #[cfg(any(test,not(windows)))]
    memory:std::sync::Mutex<Option<String>>,
    #[cfg(all(windows,not(test)))]
    entry:keyring::Entry,
}
impl Credentials{
    pub fn new(origin:&str)->Result<Self>{
        #[cfg(all(windows,not(test)))]
        { Ok(Self{entry:keyring::Entry::new("com.krysta.tauri.preview.hydra",origin).map_err(|_|"Nie można otworzyć magazynu poświadczeń Windows")?}) }
        #[cfg(any(test,not(windows)))]
        { let _=origin; Ok(Self{memory:std::sync::Mutex::new(None)}) }
    }
    pub fn load(&self)->Result<Option<String>>{
        #[cfg(all(windows,not(test)))]
        {match self.entry.get_password(){Ok(v)=>Ok(Some(v)),Err(keyring::Error::NoEntry)=>Ok(None),Err(_)=>Err("Nie można odczytać poświadczeń Hydra".into())}}
        #[cfg(any(test,not(windows)))]
        {Ok(self.memory.lock().map_err(|_|"Credential lock")?.clone())}
    }
    pub fn save(&self,token:&str)->Result<()>{
        if token.is_empty()||token.len()>16384{return Err("Invalid Hydra refresh token".into());}
        #[cfg(all(windows,not(test)))]
        {self.entry.set_password(token).map_err(|_|"Nie można zapisać sesji Hydra w magazynie Windows".into())}
        #[cfg(any(test,not(windows)))]
        {*self.memory.lock().map_err(|_|"Credential lock")?=Some(token.into());Ok(())}
    }
    pub fn clear(&self)->Result<()>{
        #[cfg(all(windows,not(test)))]
        {match self.entry.delete_credential(){Ok(())|Err(keyring::Error::NoEntry)=>Ok(()),Err(_)=>Err("Nie można usunąć zapisanej sesji Hydra".into())}}
        #[cfg(any(test,not(windows)))]
        {*self.memory.lock().map_err(|_|"Credential lock")?=None;Ok(())}
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn save_rotate_and_clear(){
        let c=Credentials::new("test").unwrap();
        assert_eq!(c.load().unwrap(),None);
        c.save("test-token").unwrap();c.save("rotated-token").unwrap();
        assert_eq!(c.load().unwrap().as_deref(),Some("rotated-token"));
        c.clear().unwrap();assert_eq!(c.load().unwrap(),None);
        assert!(c.save("").is_err());
    }
}
