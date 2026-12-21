"""Extract a single GitHub zipball without honoring links or archive paths."""
import io, os, stat, sys, zipfile
from pathlib import Path

def unpack(data,dest):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        infos=archive.infolist()
        if not infos or len(infos)>15000 or sum(i.file_size for i in infos)>128*1024**2:
            raise ValueError('archive size')
        prefix=infos[0].filename.split('/')[0]
        for info in infos:
            parts=info.filename.rstrip('/').split('/')
            kind=stat.S_IFMT(info.external_attr>>16)
            if (parts[0]!=prefix or any(p in ('','.','..') or '\\' in p or ':' in p for p in parts)
                or kind not in (0,stat.S_IFREG,stat.S_IFDIR)):
                raise ValueError('invalid archive entry')
            if info.is_dir():continue
            if len(parts)<2:raise ValueError('missing prefix')
            target=dest.joinpath(*parts[1:])
            target.parent.mkdir(parents=True,exist_ok=True)
            with target.open('xb') as out:
                out.write(archive.read(info))
            if info.external_attr>>16 & 0o111:target.chmod(0o700)

if __name__=='__main__':
    os.umask(0o077)
    unpack(sys.stdin.buffer.read(),Path(sys.argv[1]))
