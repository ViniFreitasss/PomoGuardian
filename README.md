# PomoFairPlay

Deteção de presença na cadeira com **HC-SR04** e **Arduino** (FirmataExpress), ligada ao PC via **Node.js** (Johnny-Five + `serialport`). LEDs no hardware indicam *sentado* vs *ausente*; a variante **nut** automatiza atalhos no Windows quando te levantas — útil para pausar foco / “fair play” no Pomodoro sem esquecer o timer aberto.

---

## O que faz

| Modo | Ficheiro | Comportamento |
|------|----------|----------------|
| **Base** | `johnny-five-bridge.js` | Lê distância, mantém estados `SEATED` / `AWAY`, controla LEDs verde e amarelo. |
| **Torso** | `johnny-five-bridge-torso.js` | Igual ao base, com limiares maiores (sensor voltado ao tórax / deltas ~50–65 cm). |
| **Nut (Windows)** | `johnny-five-bridge-nut.js` | Tudo do base + sequência de teclado/rato após sair da cadeira (cooldown, Win+D opcional, atalhos configuráveis por env). |

O firmware expõe o sonar por **sysex** (`SONAR_CONFIG` / `SONAR_DATA`, alinhado com PyMata / FirmataExpress), não o PingFirmata clássico.

---

## Hardware

- Arduino com **FirmataExpress** e biblioteca **Ultrasonic** (HC-SR04).
- **TRIG** / **ECHO** configuráveis (por defeito pins 11 / 10).
- **LEDs** nos pins 8 (amarelo) e 9 (verde); suporte a lógica **active-low** via `LED_ACTIVE_LOW=1`.
- Ligação USB ao PC; baud tipicamente **115200** (`FIRMATA_BAUD`).

---

## Requisitos

- [Node.js](https://nodejs.org/) (LTS recomendado)
- Cabo USB + driver da porta série (no Windows, ex.: `COM3`)
- Para `start:nut`: Windows e permissões adequadas para **@nut-tree-fork/nut-js** (teclado, rato, ecrã)

---

## Instalação

```bash
git clone <url-do-teu-repo>.git
cd pomoFairPlay
npm install
```

Defina a porta série se a deteção automática não encontrar o Arduino:

```powershell
$env:SERIAL_PORT="COM3"
npm start
```

---

## Scripts npm

| Comando | Descrição |
|---------|-----------|
| `npm start` | Bridge base (`johnny-five-bridge.js`). |
| `npm run start:torso` | Bridge com limiares para leitura de torso. |
| `npm run start:nut` | Bridge + automação no Windows (`johnny-five-bridge-nut.js`). |

Também podes correr diretamente: `node johnny-five-bridge.js` (e análogos).

---

## Variáveis de ambiente (sonar / LEDs)

| Variável | Descrição |
|----------|-----------|
| `SERIAL_PORT` | Caminho da porta (ex.: `COM3`, `/dev/ttyUSB0`). |
| `FIRMATA_BAUD` | Baud do Firmata (por defeito `115200`). |
| `TRIG_PIN` / `ECHO_PIN` | Pins do HC-SR04 (defeito `11` / `10`). |
| `SONAR_TIMEOUT_US` | Timeout do eco em microssegundos. |
| `LED_ACTIVE_LOW` | `1` se os LEDs forem active-low. |
| `DELTA_THRESHOLD_UP` / `DOWN` | Sensibilidade para mudar de estado. |
| `CONFIRM_COUNT` | Leituras consecutivas para confirmar transição. |

Na variante **nut**, há ainda filtros para leituras “muito longas” e baseline (ex.: `FAR_READING_CM`, `BASELINE_INIT_MAX_CM`, `BASELINE_SNAP_MAX_CM`, `BASELINE_SNAP_NEAR_CM`, `MAX_DISTANCE_CM`) — vê o cabeçalho de `johnny-five-bridge-nut.js` para o detalhe.

---

## Variáveis nut (só `johnny-five-bridge-nut.js`)

| Variável | Notas |
|----------|--------|
| `NUT_COOLDOWN_MS` | Espera mínima após `AWAY` antes da automação (mín. 10 s). |
| `NUT_FOCUS_DESKTOP` | `0` desliga o Win+D inicial. |
| `NUT_AFTER_DESKTOP_MS` | Pausa após Win+D. |
| `NUT_AFTER_HOTKEY_MS` | Após o primeiro atalho principal, antes do clique no centro. |
| `NUT_AFTER_CENTER_CLICK_MS` | Após o clique no centro. |
| `NUT_AFTER_CENTER_BEFORE_TAB_MS` | Pausa mínima **2 s** antes de Tab / Enter (ajustável por cima de 2 s). |
| `NUT_TAB_ENTER_GAP_MS` | Intervalo entre teclas na sequência Tab → Tab → Enter. |
| `NUT_AFTER_TAB_ENTER_MS` | Após Enter, antes do atalho final. |

A sequência exacta de teclas está documentada no próprio ficheiro; adapta os delays e `NUT_FOCUS_DESKTOP` ao teu fluxo (IDE, browser, etc.).

---

## Arquitetura (resumo)

```mermaid
flowchart LR
  subgraph hw [Arduino]
    SR04[HC-SR04]
    LED[LEDs 8/9]
  end
  subgraph pc [PC Node.js]
    SP[serialport]
    F[firmata-io]
    JF[Johnny-Five]
    Logic[Estado SEATED / AWAY]
    Nut[nut-js opcional]
  end
  SR04 -->|sysex| SP
  SP --> F --> JF --> Logic
  Logic --> LED
  Logic -->|AWAY| Nut
```

---

## Licença

ISC — vê `package.json`.

---

*Projeto experimental de IoT / produtividade: calibra o sonar com os logs no terminal até os estados ficarem estáveis no teu espaço.*
