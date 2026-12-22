# 설치 (agent가 읽는 안내)

사용자가 "설치해줘"라고 하면 이 순서로 한다. 사용자는 질문에 답하기만 한다.

1. **확인.** Node 24 이상과 git이 있는지 본다. 없으면 설치 방법만 알려 주고 멈춘다. 대신 설치하지 않는다.
2. **묻기.** 아래 여섯 가지를 한 번에 묻는다. 답이 없는 것은 「비워 두면」 값을 쓴다.

   | 묻는 것 | 비워 두면 |
   |---|---|
   | 작업 폴더를 어디에 둘까요? | 이 폴더 옆의 `workspace`(비어 있어야 한다) |
   | 어떤 팀이 필요한가요? 팀마다 짧은 영어 이름과 하는 일을 알려 주세요 | 팀 하나 |
   | 어떤 도구를 쓰나요? Claude, Codex, Gemini | Claude |
   | 읽기만 해야 하는 드라이브, 폴더, 서버 주소가 있나요? | 없음 |
   | 작업에 쓰는 서버가 있나요? SSH 별칭만 알려 주세요 | 없음 |
   | 실험 큐와 서버 모니터를 켤까요? | 끔 |

3. **시작 꼴 고르기.** 답에 맞는 것을 하나 권하고 까닭을 한 줄로 말한다.
   - `solo`: 일 하나. 팀마다 lead와 developer
   - `team`: 시스템팀(`SYS`)과 일하는 팀 하나 이상. 팀마다 lead, manager, developer
   - `lab`: 시스템팀과 팀 둘 이상, 실험 큐와 서버 모니터
4. **적기.** 답을 이 폴더의 `groundstation.json`에 적는다. 이 파일은 git에 올리지 않는다(`.gitignore`에 있다). 비밀번호와 열쇠는 묻지도 적지도 않는다. 꼴은 이렇다.

   ```json
   {
     "shape": "team",
     "workspace": "../workspace",
     "tools": ["claude", "codex"],
     "teams": [{"code": "ALPHA", "folder": "alpha", "purpose": "앱 개발"}],
     "protected": {"paths": [], "hosts": []},
     "servers": [],
     "modules": ["console", "inbox"]
   }
   ```

   - `tools`에는 `claude`가 꼭 있어야 한다. 시스템팀은 저절로 생기니 `teams`에 적지 않는다.
   - `protected.paths`에는 드라이브나 폴더의 전체 경로를 `/`로 적는다(예: `"D:/archive"`, `"//fileserver/share"`). `protected.hosts`에는 서버 이름이나 IP만 적는다(예: `"fileserver"`).
   - 큐와 모니터를 켤 때만 `modules`에 `queue`, `monitor`를 더한다. `servers`가 비어 있으면 켜지지 않는다. 모니터에는 Python이 필요하다.
5. **미리 보기.** `node init.mjs --dry-run`을 돌려 만들 파일과 바꿀 설정을 사용자에게 보여 준다.
6. **설치.** 사용자가 좋다고 하면 `node init.mjs`를 돌린다. 이때 사용자 Claude 설정(`~/.claude/settings.json`)은 바뀌지 않고, 넣을 hook이 「설정 제안」으로 나온다.
7. **설정 넣기.** 「설정 제안」을 사용자에게 보여 주고 따로 승인받는다. 승인하면 `node init.mjs --apply-settings`를 돌린다. 있던 설정은 남고 원본은 `.bak`으로 남는다. 승인하지 않으면 넣지 않고, 인박스 알림과 보호 경로 차단이 돌지 않는다고 알린다.
8. **확인.** `node init.mjs check`를 돌린다. 결과를 그대로 알린다. 실패한 것이 있으면 성공이라고 하지 않는다.
9. **첫 창 열기.** 콘솔 여는 명령과, 역할마다 여는 폴더와 첫 메시지를 코드 블록으로 준다. 예:

   ```
   너는 SYS-lead다. AGENTS.md의 순서대로 시작해.
   ```

## 나중에 바꾸기

```
node init.mjs add-team --code BETA --folder beta
node init.mjs add-role --team BETA --role researcher
node init.mjs check
```

- 더할 수 있는 직책은 lead, manager, developer, researcher다. 시스템팀은 lead와 developer만 된다.
- 다른 직책이 필요하면 그 팀의 `_ops/roles/`에 카드를 먼저 쓰고, 팀 `ROSTER.md`에 행을 직접 더한다.

- `add-team`은 `groundstation.json`을 고치지 않는다. 더한 팀을 이 파일의 `teams`에도 적어 둔다.

다시 돌려도 사용자가 고친 파일은 덮지 않는다. 건너뛴 파일과 차이를 보여 준다.

## 지우거나 옮기기

hook은 `~/.claude/settings.json`에 작업 폴더의 전체 경로로 들어 있다. 먼저 지우지 않고 작업 폴더를 없애거나 옮기면 다른 프로젝트의 Claude Code 창까지 막힐 수 있다.

1. `~/.claude/settings.json`의 `hooks`에서 작업 폴더 경로가 든 항목을 사용자에게 보여 주고, 승인받아 그 항목만 뺀다.
2. 그다음 작업 폴더를 지우거나 옮긴다. 옮겼으면 `groundstation.json`의 `workspace`를 고치고 설치 6번부터 다시 한다.
