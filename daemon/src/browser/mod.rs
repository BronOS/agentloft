//! The Browser (ADRs 0041 to 0043): the pages a project shows, and the file server behind local ones. The records are
//! the domain's (`crate::ports::Pages`), the methods `crate::handlers::browser`.

pub mod address;
pub mod files;
pub mod framing;
pub mod served;
