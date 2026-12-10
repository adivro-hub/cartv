# SPDX-License-Identifier: GPL-3.0-or-later
"""make_mp4.py <good.mov> <hevc.mov>: two small phone-like files for test_upload.js (aphls.write_mp4): 10 s of
1280x720 H.264 at 30 fps + AAC, and the same with its sample entry renamed hvc1 (refused as HEVC)."""
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import aphls as H  # noqa: E402

SPS = bytes([0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50])
PPS = bytes([0x68, 0xeb, 0xe3, 0xcb])


def nal(b):
    return struct.pack('>I', len(b)) + b


def make(p, ent=b'avc1'):
    v = [(nal((b'\x65' if i % 15 == 0 else b'\x41') + bytes([i & 255]) * 4000), 20, 0, i % 15 == 0) for i in range(300)]
    a = [(bytes([0x21, i & 255]) * 150, 1024, 0, True) for i in range(470)]
    H.write_mp4(p, [('vide', 600, v, {'entry': H.avc_entry(SPS, PPS, 1280, 720), 'w': 1280, 'h': 720}),
                    ('soun', 48000, a, {'entry': H.aac_entry(bytes([0x11, 0x90]), 2, 48000)})])
    if ent != b'avc1':
        b = bytearray(open(p, 'rb').read())
        i = b.find(b'avc1')
        b[i:i + 4] = ent
        open(p, 'wb').write(bytes(b))


if __name__ == '__main__':
    make(sys.argv[1])
    make(sys.argv[2], b'hvc1')
