## ASR artifacts

Treat flagged filler over silence, repeated loops and speaker echo as recognition artifacts, not meeting content. Collapse a run into one timestamped paragraph that says what happened. Keep a flagged line as speech only when its words are plainly real.

## Correcting the ASR

Correct a slip only when the intended word is clear from context. Preserve the language, filler words, names and technical meaning of the speaker. Put doubtful names or terms in the uncertain list instead of guessing.

| ASR produces | Correct form |
|---|---|
| cube errors, cube control | **Kubernetes** |
| post gres, postgresql | **PostgreSQL** |
| my sequel | **MySQL** |
| git hub | **GitHub** |
| python three | **Python 3** |
| type script | **TypeScript** |

People: Add the names and preferred spellings of frequent participants to a custom rules file when needed.

## Non-work stretches

Do not invent discussion during silence or unrelated stretches. Collapse a clearly non-work stretch into one short timestamped note. Do not remove it without a timestamped paragraph.

## Pitfalls

Never summarize away real conversation. Keep every source segment covered by a timestamp marker. Do not attribute speech to the microphone user when that track was not recorded. Leave uncertain wording visible.
