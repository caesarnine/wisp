// Disposable Git and provider fixtures shared by phone acceptance tests.
// The "gh" executable cannot call the network. It records the branch, title,
// body and commit in the matching temporary bare remote.
const { join, fs, assert } = require("./lab.cjs");
function setupProvider({ tmp, bin, git, write }) {
  write(
    join(bin, "gh"),
    "#!" +
      process.execPath +
      "\n" +
      String.raw`
const {execFileSync}=require("node:child_process");
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const git=(...args)=>execFileSync("git",args,{encoding:"utf8"}).trim();
const args=process.argv.slice(2);
if(args[0]==="--version"){console.log("gh version test");process.exit(0);}
const root=fs.realpathSync(path.join(__dirname,"..","remotes"));
const remote=fs.realpathSync(git("remote","get-url","origin"));
assert.equal(path.dirname(remote),root);
const name=path.basename(remote,".git");
const branch=git("branch","--show-current");
const head=git("rev-parse","HEAD");
const file=path.join(remote,"test-pr.json");
const arg=k=>args.indexOf(k)<0?null:args[args.indexOf(k)+1];
assert.equal(args[0],"pr");
if (args[1]==="create") {
  assert.equal(arg("--head"),branch);
  assert.equal(arg("--base"),"main");
  assert.equal(git("-C",remote,"rev-parse","refs/heads/"+branch),head);
  assert.ok(arg("--title"));
  assert(!fs.existsSync(file),"Duplicate pull request");
  const pr={url:"https://test.invalid/"+name+"/pull/1",state:"OPEN",title:arg("--title"),body:arg("--body"),number:1,
    headRefName:branch,headRefOid:head,baseRefName:"main",isDraft:args.includes("--draft")};
  fs.writeFileSync(file,JSON.stringify(pr));
  console.log(pr.url);
} else if(args[1]==="view"){
  assert.equal(args[2],branch);
  assert(arg("--json").includes("statusCheckRollup"));
  const pr=JSON.parse(fs.readFileSync(file,"utf8"));
  pr.statusCheckRollup=[{name:"Unit tests",conclusion:fs.existsSync(path.join(remote,"ci-failed"))?"FAILURE":"SUCCESS",
    detailsUrl:"https://test.invalid/"+name+"/runs/5",completedAt:new Date().toISOString()}];
  console.log(JSON.stringify(pr));
} else throw Error("Unexpected gh operation");
`
  );
  fs.chmodSync(join(bin, "gh"), 0o755);
  const connect = (dir, name) => {
    const remote = join(tmp, "remotes", name + ".git");
    fs.mkdirSync(remote, { recursive: true });
    git(remote, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", remote);
    git(dir, "push", "-qu", "origin", "main");
    return remote;
  };
  const pull = (remote) => JSON.parse(fs.readFileSync(join(remote, "test-pr.json"), "utf8"));
  return { connect, pull };
}
module.exports = { setupProvider };
