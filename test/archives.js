// Builds small test archives byte by byte, so hostile ones (paths leaving the folder, links) are possible too
const { gzipSync, crc32 } = require("node:zlib");

const u16 = (n) => Buffer.from([n & 255, (n >> 8) & 255]);
const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
};

/** files: { "path/in/archive": "content" }, links: { "path": "target" } */
exports.zip = (files, links = {}) => {
    const entries = [...Object.entries(files).map((e) => [...e, 0o100644]), ...Object.entries(links).map((e) => [...e, 0o120777])];
    const parts = [];
    const directory = [];
    let offset = 0;
    for (const [name, content, mode] of entries) {
        const data = Buffer.from(content);
        const common = Buffer.concat([u16(20), u16(0), u16(0), u16(0), u16(0x21), u32(crc32(data)), u32(data.length), u32(data.length), u16(Buffer.byteLength(name)), u16(0)]);
        const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, Buffer.from(name), data]);
        directory.push(Buffer.concat([Buffer.from("PK\x01\x02"), u16((3 << 8) | 20), common, u16(0), u16(0), u16(0), u32(mode * 65536), u32(offset), Buffer.from(name)]));
        parts.push(local);
        offset += local.length;
    }
    const central = Buffer.concat(directory);
    return Buffer.concat([...parts, central, Buffer.from("PK\x05\x06"), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(central.length), u32(offset), u16(0)]);
};

exports.tgz = (files) => {
    const blocks = [];
    for (const [name, content] of Object.entries(files)) {
        const data = Buffer.from(content);
        const head = Buffer.alloc(512);
        head.write(name, 0);
        head.write("0000644\0" + "0000000\0" + "0000000\0" + data.length.toString(8).padStart(11, "0") + "\0" + "00000000000\0" + "        " + "0", 100);
        head.write("ustar\x0000", 257);
        head.write(head.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
        blocks.push(head, data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
    return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
};

/** RAR 5 without compression: enough to prove that the image's 7-Zip can read rar */
exports.rar = (files) => {
    const vint = (n) => {
        const out = [];
        do {
            out.push((n & 127) | (n > 127 ? 128 : 0));
            n = Math.floor(n / 128);
        } while (n);
        return Buffer.from(out);
    };
    const block = (body, data = Buffer.alloc(0)) => {
        const sized = Buffer.concat([vint(body.length), body]);
        return Buffer.concat([u32(crc32(sized)), sized, data]);
    };
    const entries = Object.entries(files).map(([name, content]) => {
        const data = Buffer.from(content);
        const n = Buffer.from(name);
        // type file, flag "has data", data size, file flag "has CRC", size, attributes, CRC, stored, Unix, name
        return block(Buffer.concat([vint(2), vint(2), vint(data.length), vint(4), vint(data.length), vint(0o100644), u32(crc32(data)), vint(0), vint(1), vint(n.length), n]), data);
    });
    return Buffer.concat([Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"), block(Buffer.from([1, 0, 0])), ...entries, block(Buffer.from([5, 0, 0]))]);
};
