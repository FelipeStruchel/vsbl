use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureError {
    DeadPid(u32),
    Unsupported(String),
    Device(String),
    NoEncoder,
    Video(String),
    Io(String),
}

impl fmt::Display for CaptureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CaptureError::DeadPid(pid) => {
                write!(f, "O processo alvo (PID {pid}) não está em execução.")
            }
            CaptureError::Unsupported(m) => write!(f, "Não suportado: {m}"),
            CaptureError::Device(m) => write!(f, "Erro no dispositivo de áudio: {m}"),
            CaptureError::Video(m) => write!(f, "Erro na captura de vídeo: {m}"),
            CaptureError::NoEncoder => write!(f, "Nenhum codificador disponível."),
            CaptureError::Io(m) => write!(f, "Erro de E/S: {m}"),
        }
    }
}

impl std::error::Error for CaptureError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_is_ptbr() {
        assert!(CaptureError::DeadPid(7).to_string().contains("PID 7"));
        assert!(CaptureError::Device("x".into()).to_string().contains("dispositivo"));
    }
}
