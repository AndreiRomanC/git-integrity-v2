//! End-to-end contracts against real Git CLI merges in disposable repositories.
use super::*;
use super::tests::Fixture;
fn git(f: &Fixture, email: &str, args: &[&str]) -> std::process::Output {
    std::process::Command::new("git").arg("-C").arg(&f.path)
        .args(["-c","core.hooksPath=/dev/null","-c","commit.gpgsign=false"])
        .args(args).env("GIT_CONFIG_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL","/dev/null")
        .env("GIT_AUTHOR_NAME","Recorded author").env("GIT_AUTHOR_EMAIL",email)
        .env("GIT_COMMITTER_NAME","Commit service").env("GIT_COMMITTER_EMAIL","service@test")
        .output().unwrap()
}
fn run(f: &Fixture,email: &str,args: &[&str]) {
    let out=git(f,email,args);assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stderr));
}
fn authors(f: &Fixture,from:Oid,to:Oid)->Vec<ComparisonAuthor>{collect(&f.repo,from,to).unwrap()}
#[test]
fn real_automatic_merge_keeps_mainline_edits_separate_from_imported_lines_and_full_endpoint_diff() {
    let f=Fixture::new();let lines:Vec<_>=(0..100).map(|i|format!("unchanged line {i}\n")).collect();let initial=lines.concat();
    let base=f.commit("base@test",&[("shared",&initial)],&[]);
    let mut mine=lines.clone();mine[90]="Bob's own edit\n".into();let own=f.commit("bob@test",&[("shared",&mine.concat())],&[base]);
    let mut theirs=lines.clone();theirs[5]="Alice's incoming edit\n".into();let incoming=f.commit("alice@test",&[("shared",&theirs.concat())],&[base]);
    run(&f,"bob@test",&["checkout","--detach",&own.to_string()]);
    run(&f,"bob@test",&["merge","--no-ff","-m","Integration",&incoming.to_string()]);
    let tip=f.repo.head().unwrap().target().unwrap();
    let result=authors(&f,base,tip);
    let bob=result.iter().find(|a|a.email=="bob@test").unwrap();let alice=result.iter().find(|a|a.email=="alice@test").unwrap();
    assert_eq!(bob.direct_paths,["shared"]);assert_eq!(bob.paths,["shared"]);assert!(alice.direct_paths.is_empty());assert_eq!(alice.paths,["shared"]);
    assert!(bob.evidence["shared"].iter().all(|e|e.commit==own.to_string()));
    let full=compare_git_tree_file(&f.path.to_string_lossy(),"shared",&base.to_string(),&tip.to_string()).unwrap();
    assert!(full.remote_content.contains("Alice's incoming edit"));assert!(full.remote_content.contains("Bob's own edit"));
    let proof=compare_git_tree_file(&f.path.to_string_lossy(),"shared",&base.to_string(),&own.to_string()).unwrap();
    assert!(proof.remote_content.contains("Bob's own edit"));assert!(!proof.remote_content.contains("Alice's incoming edit"));
    let reverse=authors(&f,tip,base);
    for a in &result {let b=reverse.iter().find(|b|b.key==a.key).unwrap();assert_eq!(a.paths,b.paths);assert_eq!(a.direct_paths,b.direct_paths);}
    assert!(git(&f,"bob@test",&["status","--porcelain"]).stdout.is_empty());
}
#[test]
fn real_conflict_resolution_is_not_falsely_classified_as_a_personal_non_merge_edit() {
    let f=Fixture::new();let base=f.commit("base@test",&[("file","base\n")],&[]);
    let own=f.commit("bob@test",&[("file","ours\n")],&[base]);let incoming=f.commit("alice@test",&[("file","theirs\n")],&[base]);
    run(&f,"resolver@test",&["checkout","--detach",&own.to_string()]);
    let out=git(&f,"resolver@test",&["merge","--no-ff","-m","Resolve",&incoming.to_string()]);assert_eq!(out.status.code(),Some(1));
    fs::write(f.path.join("file"),"manual resolution\n").unwrap();fs::write(f.path.join("resolution-only"),"new during resolution\n").unwrap();
    run(&f,"resolver@test",&["add","file","resolution-only"]);run(&f,"resolver@test",&["commit","-m","Resolved"]);
    let tip=f.repo.head().unwrap().target().unwrap();let result=authors(&f,base,tip);
    let resolver=result.iter().find(|a|a.email=="resolver@test").unwrap();
    assert!(resolver.paths.is_empty());assert!(resolver.direct_paths.is_empty());
    assert!(result.iter().all(|a|!a.paths.contains(&"resolution-only".to_owned())));
    let full=compare_git_tree_file(&f.path.to_string_lossy(),"file",&own.to_string(),&tip.to_string()).unwrap();
    assert_eq!(full.remote_content,"manual resolution\n");
}
