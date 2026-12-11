#!/usr/bin/env bash
# Rebuilds static/games/flash/stubs/kongregate-api.swf from KongregateAPIStub.as.
# Needs Java and JPEXS FFDec (https://github.com/jindrapetrik/jpexs-decompiler): FFDEC=/path/to/ffdec-cli.jar.
# FFDec compiles AS3 by replacing the classes of an existing AS3 SWF, so this borrows a small one from the repo
# (SoundManager2's), swaps in the stub as its document class, then renames the class.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
FFDEC=${FFDEC:?set FFDEC to ffdec-cli.jar}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/src/scripts"
sed 's/KongregateAPIStub/SoundManager2_AS3/g' "$here/KongregateAPIStub.as" > "$tmp/src/scripts/SoundManager2_AS3.as"
printf 'package\n{\n   public class SoundManager2_SMSound_AS3\n   {\n      public function SoundManager2_SMSound_AS3()\n      {\n         super();\n      }\n   }\n}\n' > "$tmp/src/scripts/SoundManager2_SMSound_AS3.as"
java -jar "$FFDEC" -importScript "$root/static/games/cut-the-rope/sm2/soundmanager2_flash9.swf" "$tmp/raw.swf" "$tmp/src"
java -jar "$FFDEC" -swf2xml "$tmp/raw.swf" "$tmp/stub.xml"
sed -i -e 's/SoundManager2_SMSound_AS3/KongregateAPIStubUnused/g' -e 's/SoundManager2_AS3/KongregateAPIStub/g' \
  -e '/<item type="MetadataTag"/d' -e '/<item type="ProductInfoTag"/d' -e 's/hasMetadata="true"/hasMetadata="false"/' "$tmp/stub.xml"
java -jar "$FFDEC" -xml2swf "$tmp/stub.xml" "$root/static/games/flash/stubs/kongregate-api.swf"
