//! Writes the generated protocol files (the TS module and the capability table) into the workspace.
fn main() -> std::io::Result<()> {
    let root = agentloft_protocol::generate::workspace_root();
    agentloft_protocol::generate::write_all(&root)?;
    println!("wrote {} and {}", agentloft_protocol::generate::TS_PATH, agentloft_protocol::generate::TABLE_PATH);
    Ok(())
}
