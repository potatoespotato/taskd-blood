export PATH := env("HOME") / ".blood/bin:" + env("PATH")
installed := env("HOME") / ".local/bin/taskd-blood"

# Build, test and put the binary where Claude Code runs it
build: test
    cp taskd_blood {{installed}}.new
    mv {{installed}}.new {{installed}}
    @echo "installed {{installed}}; a running daemon keeps the old version until it restarts"

# Build next to the sources and run every test, touching nothing installed
test:
    blood check
    blood test
    blood build -o taskd_blood
    TASKD_BIN="$PWD/taskd_blood" bun test contract/socket.test.ts
