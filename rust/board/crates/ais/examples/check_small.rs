use ckanban_board_ais::{provider::{Providers,codex::CodexProvider,routines::codex_job},runs::side_call::{SideCallInput,SideCallResult}};
#[tokio::main]
async fn main(){
 let p=Providers::with(vec![std::sync::Arc::new(CodexProvider::new("/opt/homebrew/bin/codex"))]);
 let d=tempfile::tempdir().unwrap();
 std::fs::write(d.path().join("note.txt"),"amber seven").unwrap();
 for read in [true,false] {
 let i=SideCallInput{model:Some("gpt-6.3-astra".into()),effort:Some("low".into()),system:"Respond exactly with the requested text. No formatting.".into(),prompt:if read {"Use read_project_file to return the exact text of note.txt.".into()}else{"Return the word blue.".into()},cwd:read.then(||d.path().to_owned()),tools:if read {vec!["Read".into()]}else{vec![]},..Default::default()};
 match codex_job(&p,i).await {SideCallResult::Ok{text,..}=>println!("read={read}, text={text:?} correct={}",text.trim()==if read {"amber seven"}else{"blue"}),SideCallResult::Err{error,..}=>println!("failed: {error}")}
 }
}
