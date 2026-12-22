# GPU 실험 운영

Node.js 24가 필요하다. 운영 호스트의 이 폴더에서 명령을 실행하거나, 다른 작업 폴더에서 `exp.mjs`의 절대 경로를 넘긴다. 기본 저장 위치는 이 폴더의 `experiments.sqlite`다. `EXP_OPERATOR_DB`로 다른 로컬 경로를 지정할 수 있다. 여러 GPU 서버의 실행기는 같은 운영 호스트에서 CLI를 호출해야 현황이 한 곳에 모인다.

## 입력

각 줄의 JSON을 해당 명령의 입력 파일로 전달한다. 파일 대신 `-`를 지정하면 UTF-8 표준 입력을 읽는다.

| 명령 | JSON 입력 예시 |
|---|---|
| `add` | `{"project":"vision","repo":"vision/train","goal":"baseline","cmd":"python train.py","expected_minutes":180,"target_host":"gpu-example","target_gpu":["0"],"run":{"mode":"foreground","launch":["python","train.py"],"cwd":"C:/runs/baseline","log":"train.log"}}` |
| `pid` | `{"id":1,"pid":12345}` |
| `after` | 대기 중인 실험의 앞 단계를 바꿀 때 `{"id":41,"after":45}`, 지울 때 `{"id":41,"after":null}` |
| `urgent` | 대기 중인 실험을 앞당길 때 `{"id":41,"urgent":"긴급 검토"}`, 떼려면 `{"id":41,"urgent":null}` |
| `finish` | `{"id":1,"status":"done","result":"평가 완료","metrics":{"val_loss":0.412}}` |
| `cancel` | `{"id":1,"result":"사용자 요청으로 취소"}` |
| `resume` | `{"repo":"vision/train"}` |
| `reconcile [--dry-run]` | 한 번 관측한다. `--dry-run`은 읽기 전용으로 종료 후보를 한 줄씩 출력한다. |
| `watch [--interval 60] [--log 파일]` | 주기적으로 종료를 기록하고 자동 시작 실행기를 확인한다. 로그는 1 MiB에서 `.1`로 순환한다. |
| `status --json`의 `ended` | 자동 종료된 실험 수는 `counts.ended`, 최근 감시 결과는 `watch`에 있다. |

선택 칸 `urgent`는 사용자 지시가 있을 때만 쓰고 사유에 결정 기록 번호를 적는다. 같은 host·GPU 대기 줄에서 보통 항목보다 먼저 시작하고, `urgent`끼리는 등록 순서다. 실행 중인 실험은 멈추지 않고, `after`는 그대로 지킨다.

선택 칸 `cases`에는 실험 구성을 3줄·300자 이내로 적는다. 콘솔 타임라인 툴팁의 둘째 묶음과 상세 창에 보인다. 고쳐서 다시 올릴 때는 옛 항목을 `cancel`한 뒤 그 번호를 `retry_of`에 넣는다. 다음은 `add` 입력 중 해당 칸의 예다.

```json
{"goal":"baseline","cases":"두 가지 입력 크기를 비교한다."}
```

```powershell
node .\exp.mjs add .\add.json
node .\exp.mjs status --watch
node .\exp.mjs status --json
```

`repo`에는 팀에서 합의한 고정 식별값을 넣는다. 대상 GPU 모두에서 맨 앞에 선 후보 중 같은 레포의 실험은 작은 id부터 시작한다. `id`는 전체 큐에서 자동 발급하는 정수다. `add`의 선택 칸 `after`에는 먼저 끝나야 하는 실험의 id를 넣는다. `target_host`에는 작업 서버를, `target_gpu`에는 GPU 번호나 UUID를 문자열 배열로 넣는다. `finish`의 상태는 `done` 또는 `failed`다.

같은 등록 요청을 재전송할 때는 선택 필드 `request_key`(문자열 1–200자)를 지정할 수 있다. 같은 `repo`와 키면 종료된 실험까지 포함해 기존 행을 `duplicate: true`와 종료 코드 0으로 돌려준다. 동시에 등록해도 한 행만 생긴다. 새 실험에는 새 키를 쓴다.

## ETA는 큐가 계산한다

`add` 때 예상 소요 시간(분)을 `expected_minutes`로 보낸다. 0보다 크고 43200 이하인 수이며 소수도 가능하다. 등록·시작·PID·종료·취소를 기록하는 트랜잭션에서 전체 큐의 실행·대기 일정을 확인하고 영향을 받는 ETA를 갱신한다.

실행 중인 실험의 `eta`는 실제 시작 시각에 예상 소요 시간을 더한 값이다. 대상 GPU를 생략한 예전 대기 실험은 같은 저장소의 실행 및 앞선 대기 실험 중 가장 늦은 ETA 뒤에 이어진다. 각 대기 실험의 예상 시작은 `projected_start`, 예상 종료는 `eta`다. 등록 당시의 예상 종료는 `eta_initial`에 보존하고, 예상 종료가 바뀐 시각은 `eta_updated_at`에 기록한다. 예상 소요 시간이 없는 예전 실행 기록은 기존 ETA를 유지하며, 예전 대기 기록은 다음 실험의 시작을 미루지 않는다.

큐는 저장소에 관계없이 그 서버에서 대상 GPU가 하나라도 겹치는 실행 및 앞선 대기 실험의 가장 늦은 ETA를 기준으로 예상 시작을 계산한다. 지난 ETA는 현재 시각으로 본다. 같은 저장소의 앞선 대기 실험보다 먼저 시작할 수도 없다. 팀 간에는 같은 서버 식별값과 GPU 표기(번호 또는 UUID)를 사용한다. 실행기는 시작할 때 등록한 대상을 `host`와 `gpu`에 기록한다. 최초 대상은 `status --json`의 해당 레코드에 남으며 스키마는 1이다.

`hosts.json`의 선택 설정 `project_teams`에 프로젝트별 팀 이름을 지정할 수 있다. 등록하지 않은 프로젝트는 이름을 그대로 쓴다.

## 현황

`status`는 상태별 건수와 실험 테이블을 표시한다. `--watch`는 3초마다 갱신한다. 중앙 LLM이나 Python 모니터는 `--json` 출력의 `schema`, `counts`, `experiments`를 읽는다.

콘솔의 큐 추적표와 문제 목록은 `status --json`의 `flags`를 읽는다. 각 항목에는 `kind, id, repo, team, since, detail`이 있다. 표에 없는 프로젝트는 이름을 팀으로 쓴다. `since`는 기준 시각(UTC)이며, 그 시각을 넘겨야 표시된다.

| 표시 | 조건 | 문제 목록 |
|---|---|---|
| `overdue_start` | 대기 중이며 등록 당시 예상 종료 `eta_initial`에서 60분 초과. 옛 행은 `eta` 사용 | 경고 |
| `overrun` | 실행 중이며 실제 실행 시간이 예상 소요 시간의 2배 초과. 예상이 없는 옛 행은 제외 | 경고 |
| `gpu_idle` | 실행 중 모든 대상 GPU의 연속 유휴가 60분 초과. PID 확인 결과와 대상이 겹치는 실행 명세가 있는 대기 실험 번호를 표시한다 | 경고 |
| `unfinished` | `ended_at` 뒤 24시간 초과, 아직 `ended` | 정보 |

## 큐가 띄운다

실행기 안에서 앞 단계를 기다리는 요청은 `after`를 쓴다. 대상이 `ended`·`done`이면 차례에 들고, `failed`·`cancelled`이면 `flags`에 `after_blocked`가 뜨므로 주인 팀이 요청을 취소하거나 `after`로 대상을 바꾼다. 기다리는 동안 GPU를 쥐지 않으며 다른 요청은 기존 순서로 먼저 시작할 수 있다.

모든 팀은 `add`에 대상 서버(`target_host`), GPU(`target_gpu`), 예상 소요 시간(`expected_minutes`), 실행 명세(`run`)를 함께 넣는다. 감시기가 대기 실험마다 실행기를 띄운다. 팀 세션을 닫아도 실행기는 차례를 기다린다. 감시기를 다시 띄우거나 PC를 다시 켜면 대기 중인 실행기를 확인하고 빠진 것을 다시 띄운다. 이미 시작을 기록한 실험은 다시 띄우지 않는다.

`add`는 사용자 확인을 받은 뒤에만 한다. 등록하면 차례가 왔을 때 큐가 바로 띄운다.

실행 명세가 없는 예전 대기 기록은 `status --json`에 `run_missing: true`로 표시된다. 해당 실험을 `cancel`한 뒤 실행 명세를 넣어 다시 등록한다.

같은 저장소이거나 대상 GPU가 겹치는 앞선 대기 실험이 먼저다. 모든 대상 GPU에서 서로 다른 출발 가능 관측이 두 번 필요하다. 빈 장치와 아래 공존 조건을 만족하는 장치는 이어 센다. 바쁜 관측이나 수집 공백이 생기면 다시 센다. 모니터를 읽지 못하면 관측이 돌아올 때까지 기다린다.

대상 GPU가 겹치는 실행 실험에 살아 있는 `foreground` 실행기나 기록된 PID가 있으면 ETA 전후 모두 자리를 쥔다. GPU가 오래 비어도 다음 실험은 기다린다. 실행기가 끝나거나 감시기가 PID 소멸을 확인해 실험을 닫으면 다음 차례로 넘어간다. 팀이 `finish`로 끝을 기록해도 자리를 놓는다.

실행기도 PID도 없는 실험에만 `settle_minutes`를 적용한다. ETA 전에는 모든 대상 GPU가 실행 시작 이후 연속으로 이 시간만큼 비어야 한다. 코드 기본값은 10분이고 `hosts.json`의 `settle_minutes`로 바꾼다. ETA가 지나면 두 번의 빈 관측으로 출발할 수 있다.

실행 명령은 감시기의 환경 변수를 물려받는다. `cwd`는 등록할 때 기준으로 절대 경로를 저장하며 생략하면 등록한 작업 폴더다. 실행기 메시지와 명령의 표준 출력·오류는 DB 옆 `runs/<id>.log`에 모인다. 10 MiB를 넘기는 쓰기부터 같은 파일의 처음에 다시 쓴다. `log` 필드는 팀이 관리하는 로그 경로를 기록하는 용도다.

팀이 이미 `finish`로 성패·결과·지표를 적었어도 자식이 빠르게 실패하면 그 저장소에 멈춤이 걸린다. 팀이 적은 결과는 유지하며 `cancelled`는 멈춤 대상에서 제외한다.

자동 시작 뒤 `quick_fail_minutes`분(기본 2분) 안에 `foreground`가 실패하거나 `detach` 제출이 실패하면 그 저장소의 자동 시작이 멈춘다. 다른 저장소는 계속 진행한다. `status --json`의 `auto.holds`에 저장소와 원인 실험·시각·종료 코드가 남는다. 원인을 고친 뒤 다음처럼 풀면 대기 실험부터 이어진다.

```powershell
'{"repo":"vision/train"}' | node exp.mjs resume -
```

실행 방식에 맞춰 `add`의 `run`을 작성한다. `launch`는 실행 파일과 인자의 배열이다.

| 모드 | `add`의 `run` 값 |
|---|---|
| 실행기가 학습이 끝날 때까지 대기 | `{"mode":"foreground","launch":["python","train.py"],"cwd":"C:/runs/baseline","log":"train.log"}` |
| 실행기가 작업을 띄운 직후 반환 | `{"mode":"detach","launch":["python","submit_job.py"],"log":"driver.log"}` |

자식이 표준 출력에 `EXP_PID=12345`를 한 줄로 내면 큐가 PID를 보관한다. `detach` 제출에 성공하면 실험은 `running`으로 남는다. 제출 또는 실행 파일 시작에 실패하면 `failed`로 기록한다.

`detach`는 `EXP_PID`로 작업이 끝날 때까지 사는 맨 위 프로세스의 PID를 낸다. 바로 끝나는 제출 스크립트의 PID를 내면 곧바로 끝난 것으로 본다. PID를 낼 수 없으면 ETA까지 자리를 쥐므로 `expected_minutes`를 넉넉히 잡는다. ETA 뒤에는 예외 프로세스만 남아도 공통 유휴 30분으로 닫힐 수 있다.

`hosts.json`의 `auto_start`(기본 true)를 false로 두면 새 등록은 대기로 남는다. `add` 응답의 `warning`과 `status --json`의 `auto.warning`에 “자동 시작 꺼짐”이 표시된다. `notify_role`을 지정하면 알림을 받을 역할도 표시한다. 대기 실행기는 큐 코드의 수정 시각이나 크기가 바뀌면 예약을 돌려준다. 다음 감시 바퀴에서 새 코드로 다시 뜬다. 이미 기다리는 실행기도 시작 직전에 스위치를 확인한다. 실행 중인 명령은 계속 돈다. `auto.enabled`로 설정을, 각 자동 실험의 `runner`로 실행기 시작 시각과 마지막 확인 시각을 본다.

## 끝은 이렇게 기록된다

감시기가 끝을 판정하는 규칙(유휴·PID·이어받음·관측 공백)은 [WATCH.md](WATCH.md) 「끝은 이렇게 기록된다」에서 확인한다. 끝 판정을 따지거나 감시기를 고칠 때 읽는다.

`ended`는 종료가 감지됐고 성패는 아직 미기록인 상태다. 성패를 확인한 팀은 `finish`에 `{"id":4,"status":"done","result":"평가 완료","metrics":{"val_loss":0.412}}`를 보내면 된다. 기존 종료 시각은 보존된다. 재실행은 `ended` 상태인 실험도 `retry_of`로 가리킬 수 있다. 감시기 최근 바퀴, 마지막 정상 관측, 오류, 해당 바퀴의 종료 건수는 스키마 1의 `status --json`에서 `watch`로 확인한다.

## 예외 프로세스

예외 규칙과 공존 조건, 관측 결과 해석은 [WATCH.md](WATCH.md)의 「예외 프로세스」를 참고한다.

