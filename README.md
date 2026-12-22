# GroundStation

사람 한 명이 여러 AI 창(Claude Code, Codex, Gemini)과 함께 일할 때 쓰는 운영 체계의 시작 묶음입니다. 역할, 규칙 문서, 창 사이 알림, 상태를 보는 콘솔을 한 번에 만듭니다.

*A starter kit for running several AI coding sessions as a small organization: roles, rule documents, an inbox, and a local dashboard. The templates are in Korean.*

## 시작하기

1. 이 저장소를 clone합니다.
2. 폴더를 Claude Code로 엽니다.
3. "설치해줘"라고 말하고 질문에 답합니다.

서버, Codex, Gemini가 없어도 됩니다. 필요한 것은 Node 24 이상, git, Claude Code입니다.

## 들어 있는 것

| 부분 | 하는 일 |
|---|---|
| 규칙 틀 | 팀, 직책, 문서 꼴, 결정 기록, 일 맡기기, token 관리의 시작 규칙 |
| 콘솔 | 창 상태, 막힌 일, token 사용량, 규칙 문서 검사를 한 화면에서 봅니다. 이 PC에서만 열립니다 |
| 인박스 | 닫힌 창에 남기는 알림을 모아 다음에 열 때 붙입니다 |
| 보호 경로 hook | 정한 드라이브와 폴더에 쓰는 명령을 Claude Code가 실행하기 전에 막습니다 |
| 실험 큐, 서버 모니터 | GPU 서버를 쓸 때만 켭니다 |

## 알아 둘 것

- 보호 경로 hook은 Claude Code에서만 돕니다. 다른 도구는 규칙 글로만 지킵니다. script 파일 안에서 쓰는 명령, 변수로 조립한 경로, 특수한 따옴표로 감싼 경로, 다른 이름으로 이은 폴더, 상위 폴더를 통째로 지우거나 압축을 푸는 명령, 한 줄로 넣은 script는 막지 못할 수 있습니다. 실수를 줄이는 장치이지 접근 통제가 아닙니다. 중요한 저장소는 읽기 전용 계정으로도 막아 두세요.
- 작업 폴더를 지우거나 옮기기 전에 `SETUP.md` 「지우거나 옮기기」를 먼저 보세요. hook이 사용자 전체 설정에 들어 있습니다.
- Windows에서 확인했습니다. macOS와 Linux에서는 확인하지 않았습니다.
- 콘솔의 날짜와 시각은 한국 시간(KST)으로 보입니다.
- `groundstation.json`에는 서버 별칭과 보호 경로가 들어가므로 git에 올리지 않습니다.
- 코드와 문서는 MIT License를 따릅니다(`LICENSE`).
- 글꼴은 SIL Open Font License를 따릅니다. 라이선스 글은 글꼴 옆에 있습니다.
