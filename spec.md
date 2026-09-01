# SPEC-001: P2P Low-Latency Screen Sharing Engine

## 1. Contexto e Motivação (WHY)

### Problem Statement

A indisponibilidade do recurso de transmissão ao vivo do Discord no Brasil impactou fluxos de comunicação em tempo real entre pequenos grupos (compartilhamento de tela de alta taxa de quadros e jogos). Soluções proprietárias centralizadas apresentam dependência de infraestrutura externa e limitações de banda/resolução em contas gratuitas.

### Architecture Constraints & Trade-offs

* **Infraestrutura Existente:** VPS alocada nos EUA (alta capacidade de CPU/RAM, porém com Latência de Rede/RTT alto para clientes no Brasil: ~130ms-180ms).
* **Decisão Arquitetural (P2P Mesh vs. SFU):**
* **Por que NÃO usar SFU (LiveKit, Mediasoup, Janus) na VPS EUA:** Um servidor SFU centralizaria a mídia na VPS. O fluxo de vídeo faria o trajeto `Brasil (Origem) -> EUA (VPS) -> Brasil (Destino)`, adicionando no mínimo ~300ms de latência ida e volta, degradando a experiência de tempo real.
* **Por que USAR P2P Mesh com Signaling na VPS EUA:** A VPS atua exclusivamente no plano de controle (*Signaling* e *NAT Traversal*). O RTT dos EUA afeta apenas a fase de aperto de mão (*handshake* SDP/ICE, ~0.5s no início). Todo o tráfego de alta intensidade (mídia/áudio/vídeo) trafega diretamente entre os peers no Brasil via WebRTC, garantindo latência de rede local (10ms-40ms).



---

## 2. Arquitetura da Solução

```
                    +----------------------------------+
                    |        VPS (EUA) - Control       |
                    |  - Caddy / Nginx (TLS)           |
                    |  - Signaling Server (Node/WS)    |
                    |  - Coturn (STUN/TURN)            |
                    +----------------------------------+
                               /            \
       1. Signaling & ICE     /              \ 1. Signaling & ICE
          (WebSocket/EUA)    /                \    (WebSocket/EUA)
                            v                  v
                 +-------------------+   +-------------------+
                 | Client A (Host)   |   | Client B (Peer)   |
                 | Brasil            |   | Brasil            |
                 +-------------------+   +-------------------+
                           |                       ^
                           +-----------------------+
                             2. Direct Media Stream
                                (P2P WebRTC / BR)

```

---

## 3. Matriz de Capacidades Funcionais (WHAT)

### C1. Captura e Ingestão de Mídia (Host)

* **Screen & Window Selection:** Capacidade de selecionar monitores completos, janelas de aplicações específicas ou abas do navegador via APIs nativas do sistema operacional.
* **Loopback Audio Capture:** Captura integrada do áudio do sistema (áudio da aplicação/jogo) junto com o feed de vídeo, além de canal isolado para microfone.
* **Target Profile:** Suporte nativo a transmissões a 60 FPS com resolução adaptativa (720p/1080p).

### C2. Plano de Sinalização e Sessão (Signaling Plane)

* **Ephemeral Rooms:** Criação instantânea de salas identificadas por slugs/tokens únicos (ex: `/room/sala-do-game`).
* **Peer State Management:** Gerenciamento do ciclo de vida das conexões na sala (entrada, saída, queda de conexão e reconexão automática).
* **SDP/ICE Relay:** Revezamento transparente de mensagens de negociação (*Offer*, *Answer* e *ICE Candidates*) entre peers via protocolo WebSocket seguro (`wss://`).

### C3. Atravessamento de Rede & NAT Traversal

* **STUN Auto-Discovery:** Mapeamento de IPs públicos para redes domésticas padrão.
* **TURN Relay Fallback:** Atuação em redes sob CGNAT estrito, corporativas ou firewalls que bloqueiam tráfego UDP direto, redirecionando o tráfego de mídia criptografado via porta 443/TCP.

### C4. Consumo e Visualização (Peers)

* **Zero-Install Client:** Acesso completo via navegador Web (Desktop e Mobile) sem necessidade de executáveis ou extensões proprietárias.
* **Low-Inertia Playback:** Renderização de vídeo de ultra-baixa latência usando elementos `<video>` HTML5 com sincronização de áudio via Web Audio API.
* **Controls & Layout:** Modo tela cheia, ajuste de volume individual por participante e indicador visual de saúde da conexão (jitter/perda de pacotes).

---

## 4. Stack Tecnológico e Ferramentas Recomendadas (HOW)

| Camada | Ferramenta / Tecnologia | Justificativa Tecnológica |
| --- | --- | --- |
| **Reverse Proxy & TLS** | **Caddy Server** | Emissão e renovação automática de certificados SSL (Let's Encrypt), suporte nativo a WebSockets e sintaxe de configuração simplificada. |
| **Signaling Server** | **Node.js + Socket.io** *(ou PeerJS Server)* | Ecossistema maduro para gerenciamento de salas e pub/sub via WebSockets com reconexão automática nativa. |
| **NAT Traversal** | **Coturn** | Servidor STUN/TURN open-source de altíssimo desempenho. Consumo irrisório de CPU/RAM na VPS quando operando apenas como STUN. |
| **Media API Client** | **WebRTC Native API** *(ou PeerJS client)* | Abstração da negociação Mesh P2P no navegador sem necessidade de bibliotecas pesadas de terceiros. |
| **Orquestração** | **Docker Compose** | Isolamento de serviços, facilidade de implantação e reprodutibilidade do ambiente na VPS. |

---

## 5. Plano de Execução (Roadmap de Implantação)

### Fase 1: Infraestrutura de Sinalização e Rede na VPS

1. **Configuração do Coturn (STUN/TURN):**
* Subir o container `coturn/coturn` mapeando as portas UDP/TCP `3478` e faixa de portas dinâmicas para comunicação ICE.
* Definir credenciais fixas de autenticação (secret/user-password) para uso no cliente WebRTC.


2. **Deploy do Reverse Proxy e Signaling:**
* Configurar Caddy para rotear HTTPS no domínio/subdomínio e realizar *upgrade* de conexão WebSocket para o container de sinalização.



### Fase 2: Protocolo de Sinalização (Backend)

1. **Modelagem do Event Loop de Sinalização:**
* Implementar eventos básicos no servidor WebSocket: `join-room`, `signal` (repassa SDP/ICE para determinado `peerId`) e `user-disconnected`.
* Garantir que conexões duplicadas ou mortas sejam encerradas sem deixar estados "fantasma" na sala.



### Fase 3: Frontend & Integração WebRTC

1. **Módulo de Mídia (Host):**
* Implementar chamada à API `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 60 }, audio: true })`.


2. **Módulo de Conexão Peer-to-Peer:**
* Configurar a instância de `RTCPeerConnection` injetando os servidores STUN/TURN da VPS.
* Ao receber ofertas SDP via WebSocket, estabelecer os *data channels* e *media tracks*.
* Ligar os streams de entrada diretamente no elemento de mídia HTML5 do cliente.



### Fase 4: Validação & Ajustes Finos

1. **Verificação de Topologia:**
* Validar através da ferramenta `chrome://webrtc-internals` se a conexão estabelecida entre os dois navegadores no Brasil está operando em modo `typ srflx` ou `typ host` (conexão direta P2P) e não caindo desnecessariamente em `typ relay` (passando mídia pelos EUA).


2. **Otimização de Transmissão:**
* Forçar o codec **VP9** ou **H.264** para alavancar aceleração por hardware da GPU do host transmitindo o jogo/tela.
