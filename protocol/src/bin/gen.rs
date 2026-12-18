//! Writes the generated protocol files (the TS modules, the capability table, the since table) into the workspace.
fn main() -> std::io::Result<()> {
    let root = agentloft_protocol::generate::workspace_root();
    agentloft_protocol::generate::write_all(&root)?;
    for (path, _) in agentloft_protocol::generate::generated() {
        println!("wrote {path}");
    }
    Ok(())
}
