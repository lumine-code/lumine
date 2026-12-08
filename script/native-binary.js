"use strict";

const fs = require("node:fs");

const PE_MACHINES = new Map([
  [0x014c, "ia32"],
  [0x01c4, "arm"],
  [0x8664, "x64"],
  [0xaa64, "arm64"],
]);
const ELF_MACHINES = new Map([
  [3, "ia32"],
  [40, "arm"],
  [62, "x64"],
  [183, "arm64"],
]);
const MACH_O_CPUS = new Map([
  [7, "ia32"],
  [12, "arm"],
  [0x01000007, "x64"],
  [0x0100000c, "arm64"],
]);

function machineName(machines, id) {
  const arch = machines.get(id);
  if (!arch) throw new Error(`unrecognized machine 0x${id.toString(16)}`);
  return arch;
}

function readMachO(read, size, header) {
  function readThin(sliceHeader) {
    const magic = sliceHeader.readUInt32BE();
    if (magic === 0xfeedface || magic === 0xfeedfacf) return sliceHeader.readUInt32BE(4);
    if (magic === 0xcefaedfe || magic === 0xcffaedfe) return sliceHeader.readUInt32LE(4);
    throw new Error("invalid Mach-O slice magic");
  }
  const magic = header.readUInt32BE();
  const fat64 = magic === 0xcafebabf || magic === 0xbfbafeca;
  const fat32 = magic === 0xcafebabe || magic === 0xbebafeca;
  if (!fat64 && !fat32) return [machineName(MACH_O_CPUS, readThin(header))];

  const littleEndian = magic === 0xbfbafeca || magic === 0xbebafeca;
  const uint32 = littleEndian ? "readUInt32LE" : "readUInt32BE";
  const uint64 = littleEndian ? "readBigUInt64LE" : "readBigUInt64BE";
  const count = header[uint32](4);
  const entrySize = fat64 ? 32 : 20;
  const tableEnd = 8 + count * entrySize;
  if (count < 1 || tableEnd > size) throw new Error("invalid Mach-O architecture table");
  const architectures = new Set();
  for (let tableOffset = 8; tableOffset < tableEnd; tableOffset += entrySize) {
    const entry = read(tableOffset, entrySize);
    const offset = fat64 ? Number(entry[uint64](8)) : entry[uint32](8);
    const length = fat64 ? Number(entry[uint64](16)) : entry[uint32](12);
    if (offset < tableEnd || length < 8 || offset + length > size) {
      throw new Error("invalid Mach-O slice bounds");
    }
    const cpu = readThin(read(offset, 8));
    if (cpu !== entry[uint32](0)) throw new Error("Mach-O slice disagrees with architecture table");
    architectures.add(machineName(MACH_O_CPUS, cpu));
  }
  return [...architectures].sort();
}

function readNativeBinary(file) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    function read(offset, length) {
      if (offset < 0 || offset + length > size) throw new Error("truncated binary header");
      const buffer = Buffer.alloc(length);
      if (fs.readSync(fd, buffer, 0, length, offset) !== length) {
        throw new Error("truncated binary header");
      }
      return buffer;
    }
    const header = read(0, 8);
    if (header.readUInt16LE() === 0x5a4d) {
      // The DOS header points to the PE signature and COFF machine field.
      const offset = read(0x3c, 4).readUInt32LE();
      if (offset < 64) throw new Error("invalid PE header offset");
      const pe = read(offset, 24);
      if (pe.readUInt32LE() !== 0x00004550) throw new Error("invalid PE signature");
      return { format: "PE", architectures: [machineName(PE_MACHINES, pe.readUInt16LE(4))] };
    }
    if (header.readUInt32BE() === 0x7f454c46) {
      const elfClass = header[4];
      const byteOrder = header[5];
      if (![1, 2].includes(elfClass) || ![1, 2].includes(byteOrder)) {
        throw new Error("invalid ELF class or byte order");
      }
      const machine = read(18, 2);
      const id = byteOrder === 1 ? machine.readUInt16LE() : machine.readUInt16BE();
      const arch = machineName(ELF_MACHINES, id);
      if ((elfClass === 2) !== (arch === "x64" || arch === "arm64")) {
        throw new Error("ELF class disagrees with its machine");
      }
      return { format: "ELF", architectures: [arch] };
    }
    const magic = header.readUInt32BE();
    if (
      [
        0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf,
        0xbfbafeca,
      ].includes(magic)
    ) {
      return { format: "Mach-O", architectures: readMachO(read, size, header) };
    }
    throw new Error("unrecognized PE, ELF, or Mach-O magic");
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readNativeBinary };
