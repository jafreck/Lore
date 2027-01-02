use crate::{Error, IndexOptions, Result};
use std::{
    io::{Read, Seek, SeekFrom},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

const MAX_STDERR: u64 = 16 * 1024 * 1024;

/// Use a file rather than a pipe: a grandchild inheriting stderr must not
/// block the collector on EOF after the indexer exits.
pub(super) fn run(
    command: &mut Command,
    timeout: Duration,
    options: Option<&IndexOptions>,
) -> Result<()> {
    if let Some(options) = options {
        options.check_cancelled()?;
    }
    let mut stderr = tempfile::tempfile()?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr.try_clone()?);
    let name = command.get_program().to_string_lossy().into_owned();
    let mut tree = ProcessTree::spawn(command)?;
    let start = Instant::now();
    loop {
        if let Some(options) = options {
            options.check_cancelled()?;
        }
        if stderr.metadata()?.len() > MAX_STDERR {
            return Err(Error::Invalid(format!("{name} exceeded the stderr limit")));
        }
        if let Some(status) = tree.child.try_wait()? {
            if status.success() {
                return Ok(());
            }
            stderr.seek(SeekFrom::Start(0))?;
            let mut bytes = Vec::new();
            stderr.take(16 * 1024).read_to_end(&mut bytes)?;
            let message = String::from_utf8_lossy(&bytes);
            return Err(Error::Invalid(format!(
                "{name} failed ({status}): {}",
                message.trim()
            )));
        }
        if !timeout.is_zero() && start.elapsed() >= timeout {
            return Err(Error::Invalid(format!(
                "{name} timed out after {} ms",
                timeout.as_millis()
            )));
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

struct ProcessTree {
    child: Child,
    #[cfg(windows)]
    job: windows::Job,
}

impl ProcessTree {
    fn spawn(command: &mut Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        let job = windows::Job::prepare(command)?;
        let tree = Self {
            child: command.spawn()?,
            #[cfg(windows)]
            job,
        };
        #[cfg(windows)]
        tree.job.start(&tree.child)?;
        Ok(tree)
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            // SAFETY: we created the child's private group with process_group(0).
            unsafe { libc::killpg(self.child.id() as libc::pid_t, libc::SIGKILL) };
        }
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
mod windows {
    use std::{
        io,
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
            process::{ChildExt, CommandExt},
        },
        process::{Child, Command},
        ptr,
    };

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const std::ffi::c_void, name: *const u16) -> RawHandle;
        fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
        fn TerminateJobObject(job: RawHandle, exit_code: u32) -> i32;
        fn ResumeThread(thread: RawHandle) -> u32;
    }

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn prepare(command: &mut Command) -> io::Result<Self> {
            // Assign to a job before the indexer can create any children.
            const CREATE_SUSPENDED: u32 = 0x4;
            command.creation_flags(CREATE_SUSPENDED);
            // SAFETY: null selects an unnamed job with default security.
            let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: the new, non-null handle has not been transferred elsewhere.
            Ok(Self(unsafe { OwnedHandle::from_raw_handle(job) }))
        }

        pub(super) fn start(&self, child: &Child) -> io::Result<()> {
            // SAFETY: all handles are borrowed from their live owners.
            unsafe {
                if AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) == 0
                    || ResumeThread(child.main_thread_handle().as_raw_handle()) == u32::MAX
                {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        }

        pub(super) fn terminate(&self) {
            // SAFETY: the job handle remains valid until this owner is dropped.
            unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) };
        }
    }
}
