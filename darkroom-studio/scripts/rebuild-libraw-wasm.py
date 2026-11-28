#!/usr/bin/env python3
"""Build Darkroom's Nikon HE-capable libraw-wasm package in a fresh directory.

Requires Python 3.12+, curl, node/npm, and Emscripten 5.0.7 activated on PATH.
Run: python3 scripts/rebuild-libraw-wasm.py --output vendor
All downloads/build products remain in a temporary directory; no system installs.
"""
from pathlib import Path
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile

VERSION = '1.6.0-darkroom.20261128'
LIBRAW_COMMIT = '09b14e753d741bfb1069ec486eaceb927b29f61b'
SOURCES = {
    'libraw.tar.gz': (
        f'https://github.com/LibRaw/LibRaw/archive/{LIBRAW_COMMIT}.tar.gz',
        '9de8b6eb0939ed8e91f32ad13909ae7288a3118f061c85bd72eacacc627c651b'),
    'wrapper.tar.gz': (
        'https://github.com/ybouane/LibRaw-Wasm/archive/refs/tags/v1.6.0.tar.gz',
        'f2a2a51ef13d8d808c5edc709332ecd712a242bffc725540d5778590d8a91ccc'),
    'lcms.tar.gz': (
        'https://github.com/mm2/Little-CMS/archive/refs/tags/lcms2.19.1.tar.gz',
        '267705e278e2f7c2fb886c259dadcbaeb2be52748bcbc71c79f08aacacb7a709'),
}
COMMON = ['-O3', '-flto', '-msimd128', '-pthread', '-DNDEBUG', '-fexceptions']


def run(command, cwd=None):
    subprocess.run([str(value) for value in command], check=True, cwd=cwd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Path('vendor'))
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    compiler = shutil.which('emcc')
    if not compiler:
        raise SystemExit('Activate Emscripten 5.0.7 before running this script.')
    version = subprocess.check_output([compiler, '--version'], text=True)
    if not re.search(r'\b5\.0\.7\b', version):
        raise SystemExit(f'Emscripten 5.0.7 required, found: {version.splitlines()[0]}')
    ems = Path(compiler).resolve().parent
    # A fresh build directory prevents stale objects when source/flags change.
    with tempfile.TemporaryDirectory(prefix='darkroom-libraw-') as work:
        root = Path(work)
        for name, (url, expected) in SOURCES.items():
            archive = root / name
            run(['curl', '-fL', '--retry', '3', url, '-o', archive])
            if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
                raise SystemExit(f'Source checksum mismatch: {name}')
            with tarfile.open(archive) as source:
                source.extractall(root, filter='data')
        lr = root / f'LibRaw-{LIBRAW_COMMIT}'
        cms = root / 'Little-CMS-lcms2.19.1'
        wrapper = root / 'LibRaw-Wasm-1.6.0'
        objects = root / 'objects'
        objects.mkdir()
        # Warm ports once before compiling in parallel.
        run([ems / 'emcc', '-sUSE_LIBJPEG=1', '-sUSE_ZLIB=1', '-sUSE_LIBPNG=1',
             '-pthread', '-c', '-x', 'c', '/dev/null', '-o', objects / 'warmup.o'])
        sources = sorted(set(re.findall(
            r'^object/[^\n]+\.o: (src/[^ ]+\.cpp)',
            (lr / 'Makefile.dist').read_text(), re.M)))
        if 'src/decoders/nikonhe.cpp' not in sources:
            raise SystemExit('Pinned source list does not contain the Nikon HE decoder.')
        jobs = []
        for source in sources:
            obj = objects / ('raw_' + Path(source).stem + '.o')
            jobs.append(([ems / 'em++', *COMMON, '-DUSE_LCMS2', '-DUSE_JPEG',
                          '-DUSE_JPEG8', '-DUSE_ZLIB', '-sUSE_LIBJPEG=1',
                          '-sUSE_ZLIB=1', '-I' + str(lr), '-I' + str(cms / 'include'),
                          '-c', lr / source, '-o', obj], obj))
        for source in sorted((cms / 'src').glob('*.c')):
            obj = objects / ('cms_' + source.stem + '.o')
            jobs.append(([ems / 'emcc', *COMMON, '-I' + str(cms / 'include'),
                          '-c', source, '-o', obj], obj))
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda job: run(job[0]), jobs))
        for prefix, archive in [('raw_', 'libraw.a'), ('cms_', 'liblcms2.a')]:
            run([ems / 'emar', 'rcs', root / archive,
                 *[obj for _, obj in jobs if obj.name.startswith(prefix)]])
        run([ems / 'em++', '--bind', *COMMON, '-I' + str(lr),
             '-sUSE_LIBPNG=1', '-sUSE_LIBJPEG=1', '-sUSE_ZLIB=1',
             '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sDISABLE_EXCEPTION_CATCHING=0',
             '-sALLOW_MEMORY_GROWTH=1', '-sINITIAL_MEMORY=256MB',
             '-sMAXIMUM_MEMORY=2GB', '-sENVIRONMENT=web,worker',
             wrapper / 'libraw_wrapper.cpp', root / 'liblcms2.a',
             root / 'libraw.a', '-o', wrapper / 'libraw.js'])
        # Use the upstream bundling script with its pinned esbuild version.
        run(['npm', 'install', '--prefix', root / 'bundler', 'esbuild@0.28.1',
             '--no-audit', '--no-fund', '--cache', root / 'npm-cache'])
        (wrapper / 'node_modules').symlink_to(root / 'bundler/node_modules')
        run(['node', 'build.js'], cwd=wrapper)
        package = json.loads((wrapper / 'package.json').read_text())
        package['version'] = VERSION
        package['files'] = ['dist/*', 'licenses/*', 'BUILD_INFO.json']
        (wrapper / 'package.json').write_text(json.dumps(package, indent=2) + '\n')
        # Emscripten ports default to cache/ports, including their license sources.
        ports = ems / 'cache/ports'
        licenses = wrapper / 'licenses'
        licenses.mkdir()
        license_files = [
            (lr / 'LICENSE.CDDL', 'LibRaw.CDDL.txt'),
            (lr / 'COPYRIGHT', 'LibRaw.COPYRIGHT.txt'),
            (cms / 'LICENSE', 'LCMS.LICENSE.txt'),
            (ports / 'libjpeg/jpeg-9f/README', 'libjpeg.README.txt'),
            (ports / 'libpng/libpng-1.6.55/LICENSE', 'libpng.LICENSE.txt'),
            (ports / 'zlib/zlib-1.3.1/LICENSE', 'zlib.LICENSE.txt'),
            (ems / 'LICENSE', 'Emscripten.LICENSE.txt'),
        ]
        for source, name in license_files:
            shutil.copyfile(source, licenses / name)
        info = {
            'libraw_commit': LIBRAW_COMMIT,
            'libraw_source': SOURCES['libraw.tar.gz'][0],
            'wrapper_version': '1.6.0',
            'wrapper_source': SOURCES['wrapper.tar.gz'][0],
            'lcms_version': '2.19.1',
            'emscripten_version': '5.0.7',
            'wasm_sha256': hashlib.sha256((wrapper / 'dist/libraw.wasm').read_bytes()).hexdigest(),
            'compiler_flags': COMMON,
            'features': ['LCMS2', 'JPEG', 'ZLIB', 'Nikon HE/HE*'],
            'initial_memory': 268435456,
            'maximum_memory': 2147483648,
            'source_archive_sha256': {name: source[1] for name, source in SOURCES.items()},
        }
        (wrapper / 'BUILD_INFO.json').write_text(json.dumps(info, indent=2) + '\n')
        run(['npm', 'pack', '--ignore-scripts', '--pack-destination', output,
             '--cache', root / 'npm-cache'], cwd=wrapper)
        print(output / f'libraw-wasm-{VERSION}.tgz')
        print('WASM SHA-256:', info['wasm_sha256'])


if __name__ == '__main__':
    main()
