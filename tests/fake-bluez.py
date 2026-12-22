#!/usr/bin/env python3
"""BlueZ e fone Edifier simulados, para testar a extensão sem hardware.

Uso: fake-bluez.py {v1|v2|v2xor|v25}   (no barramento de DBUS_SYSTEM_BUS_ADDRESS)
O estado do fone sai em JSON na saída padrão a cada comando de escrita.
Test.Set("anc", modo) simula o botão físico; Test.Connected(bool), ligar e desligar.
"""
import json
import os
import socket
import sys
import time

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

KIND = sys.argv[1]
V1 = KIND == 'v1'
V25 = KIND == 'v25'  # respostas de um W820NB Plus V25 real
XOR = KIND in ('v2xor', 'v25')
MAC = 'AA:BB:CC:01:02:03'
DEV = '/org/bluez/hci0/dev_' + MAC.replace(':', '_')
FD = DEV + '/fd0'
CONTROL = 'edf00000-edfe-dfed-fedf-edfedfedfedf'
OM, PROPS = 'org.freedesktop.DBus.ObjectManager', 'org.freedesktop.DBus.Properties'
D8 = [3, 1, 1, 2, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0x23, 0, 0, 0, 0x40, 4] + [0] * 8

if V25:
    D8 = list(bytes.fromhex('01010104010101010003010100370100' '1f70000094002100000000'))


class Headset:
    def __init__(self):
        self.anc = [3, 6] if V1 else [16, 1]
        self.level, self.ldac, self.eq = 6, 0, 0
        self.bands = [[i, 0, f >> 8, f & 255, 6, 7] for i, f in enumerate((100, 2000, 4000, 8000))]
        if V25:
            self.anc, self.ldac, self.eq = [16, 5], 1, 3
            self.bands = [[i, 0, f >> 8, f & 255, 6, 7] for i, f in enumerate((100, 1000, 3000, 6000))]
        self.ldac = int(os.environ.get('LDAC', self.ldac))
        self.buf, self.sock, self.last_anc = b'', None, 0
        self.lost = set()

    def send(self, cmd, payload, head=0xBB):
        if V1:
            f = [head, len(payload) + 1, cmd, *payload]
            s = sum(f) + 0x2019
            f += [s >> 8 & 255, s & 255]
        else:
            p = [b ^ 0xA5 for b in payload] if XOR else payload
            f = [head, 0xEC, cmd, 0, len(p), *p]
            f.append(sum(f) & 255)
        data = bytes(f)
        self.sock.send(data[:4])  # fragmentado de propósito
        self.sock.send(data[4:])

    def anc_query(self):
        if V1:
            return self.anc
        return self.anc + ([self.level] if self.anc[1] == 4 else [])

    def readable(self, sock, _cond):
        try:
            data = sock.recv(1024)
        except OSError:
            data = b''
        if not data:
            sock.close()
            print('canal fechado', flush=True)
            return False
        self.buf += data
        while self.buf:
            b = self.buf
            if V1:
                if len(b) < 3 or len(b) < b[1] + 4:
                    return True
                n = b[1] + 4
                frame, self.buf = b[:n], b[n:]
                assert (sum(frame[:-2]) + 0x2019) & 0xFFFF == frame[-2] << 8 | frame[-1]
                self.handle(frame[2], list(frame[3:-2]))
            elif b[0] != 0xAA or len(b) > 1 and b[1] != 0xEC:
                self.buf = b[1:]  # quadro V1: ignorado
            else:
                if len(b) < 6 or len(b) < 6 + b[4]:
                    return True
                n = 6 + b[4]
                frame, self.buf = b[:n], b[n:]
                assert sum(frame[:-1]) & 255 == frame[-1]
                p = [x ^ 0xA5 for x in frame[5:-1]] if XOR else list(frame[5:-1])
                self.handle(frame[2], p)
        return True

    def handle(self, cmd, p):
        queries = {
            0xD8: lambda: D8, 0xC8: lambda: [int(x, 16) for x in MAC.split(':')],
            0xD0: lambda: [83], 0xC6: lambda: [1, 0, 2], 0xCC: self.anc_query,
            0x48: lambda: [self.ldac], 0xD5: lambda: [self.eq],
        }
        if not V1:
            queries[0x43] = lambda: [10 if V25 else 8, 4, *sum(self.bands, []), 0, 0, 0, 0]
        if V25:
            del queries[0x48]
            queries[0x91] = lambda: [8, self.ldac]
            queries[0x7C] = lambda: [0, 1]
            queries[0xAD] = lambda: [2, 1, 1, 0x7F, 0xAB, 0xCD, 0xEF, 0x99, 0x88, 7, *b'Celular']
        if cmd in queries:
            self.send(cmd, queries[cmd]())
            return
        if cmd in (0xC4, 0x44, 0x92, 0x49) and cmd not in self.lost:
            self.lost.add(cmd)   # o primeiro de cada tipo se perde
            print('perdido', hex(cmd), p, flush=True)
            return
        if cmd == 0xC1 and V25 and len(p) > 2 and self.anc[1] != p[1]:
            print('C1 com nível: recusado', p, flush=True)
            return
        if cmd == 0xC1:
            if time.time() - self.last_anc < 1.25:
                print('C1 cedo demais, ignorado', flush=True)
                return
            self.last_anc = time.time()
            self.count = getattr(self, 'count', 0) + 1
            if V25 and self.count % 3 == 1:
                print('C1 perdido', p, flush=True)
                return
            if V1:
                self.anc = [p[0], p[1] if len(p) > 1 else self.anc[1]]
                self.send(cmd, self.anc)
            else:
                self.anc = p[:2]
                self.level = p[2] if len(p) > 2 else self.level
                self.send(cmd, self.anc + [self.level])
                self.send(0xCC, self.anc_query())
        elif cmd == (0x92 if V25 else 0x49):
            assert not V25 or p[0] == 8 and p[2] == 0xFF
            self.ldac = p[1 if V25 else 0]
            self.send(cmd, p)
            if os.environ.get('KEEP'):   # o fone aceita sem cair
                return
            bluez.paired_ok = not V25  # o V25 esquece o computador
            GLib.timeout_add(400, bluez.set_connected, False)
        elif cmd == 0xC4:
            self.eq = p[0]
            self.send(cmd, p, 0xCC)
        elif cmd == 0x44 and not V1:
            self.bands[p[0]] = p
            self.send(cmd, [1])
        else:
            return
        print(json.dumps({'cmd': hex(cmd), 'payload': p, 'anc': self.anc, 'level': self.level,
                          'ldac': self.ldac, 'eq': self.eq,
                          'gains': [b[4] for b in self.bands]}), flush=True)


class Object(dbus.service.Object):
    @dbus.service.signal(PROPS, signature='sa{sv}as')
    def PropertiesChanged(self, iface, changed, invalidated):
        pass


class Root(dbus.service.Object):
    @dbus.service.method(OM, out_signature='a{oa{sa{sv}}}')
    def GetManagedObjects(self):
        return bluez.objects()

    @dbus.service.signal(OM, signature='oa{sa{sv}}')
    def InterfacesAdded(self, path, ifaces):
        pass

    @dbus.service.method('edifier.Test', in_signature='sy')
    def Set(self, key, value):
        headset.anc = [headset.anc[0], int(value)] if not V1 else [int(value), 6]
        headset.send(0xCC, headset.anc_query())

    @dbus.service.method('edifier.Test', in_signature='b')
    def Connected(self, value):
        bluez.set_connected(bool(value))


class Bluez(Object):
    profile = None

    @dbus.service.method('org.bluez.ProfileManager1', in_signature='osa{sv}', sender_keyword='sender')
    def RegisterProfile(self, path, uuid, options, sender=None):
        assert uuid == CONTROL and options['Role'] == 'client'
        self.profile = (sender, path)

    @dbus.service.method('org.bluez.ProfileManager1', in_signature='o')
    def UnregisterProfile(self, path):
        self.profile = None
        print('perfil removido', flush=True)

    connected = True
    paired_ok = True   # o fone ainda tem a chave
    paired = True      # o BlueZ ainda tem a chave
    present = True
    rssi = False

    def objects(self):
        dev = {'Address': MAC, 'Name': 'EDIFIER W820NB Plus', 'Alias': 'EDIFIER W820NB Plus',
               'Adapter': dbus.ObjectPath('/org/bluez/hci0'),
               'Connected': self.connected, 'Paired': self.paired,
               'UUIDs': dbus.Array([CONTROL, '0000110b-0000-1000-8000-00805f9b34fb'])}
        if self.rssi:
            dev['RSSI'] = dbus.Int16(-50)
        out = {DEV: {'org.bluez.Device1': dbus.Dictionary(dev, signature='sv')}} if self.present else {}
        out['/org/bluez/hci0'] = {'org.bluez.Adapter1': dbus.Dictionary(
            {'Address': '7F:AB:CD:EF:99:88'}, signature='sv')}
        if self.connected:
            if headset.ldac:
                rate = 0x10 if os.environ.get('KEEP') else {1: 0x10, 2: 0x04}[headset.ldac]
                codec, conf = 0xFF, [0x2D, 1, 0, 0, 0xAA, 0, rate, 1]
            else:
                codec, conf = 0, [0x21, 0x15, 2, 53]
            out[FD] = {'org.bluez.MediaTransport1': dbus.Dictionary({
                'Device': dbus.ObjectPath(DEV), 'UUID': '0000110a-0000-1000-8000-00805f9b34fb',
                'Codec': dbus.Byte(codec), 'Configuration': dbus.ByteArray(bytes(conf)),
            }, signature='sv')}
        return dbus.Dictionary(out, signature='oa{sa{sv}}')

    def set_connected(self, value):
        self.connected = value
        print('conectado' if value else 'desconectado', flush=True)
        if not value and headset.sock:
            try:
                headset.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        device.PropertiesChanged('org.bluez.Device1', {'Connected': value}, [])
        return False


class Device(Object):
    @dbus.service.method('org.bluez.Device1', in_signature='s')
    def ConnectProfile(self, uuid):
        ours, theirs = socket.socketpair()
        ours.setblocking(True)
        headset.sock, headset.buf = ours, b''
        GLib.io_add_watch(ours, GLib.IO_IN | GLib.IO_HUP, headset.readable)
        sender, path = bluez.profile
        bus.call_async(sender, path, 'org.bluez.Profile1', 'NewConnection', 'oha{sv}',
                       (DEV, dbus.types.UnixFd(theirs), {}), lambda *a: None, print)
        theirs.close()

    @dbus.service.method('org.bluez.Device1', in_signature='s')
    def DisconnectProfile(self, uuid):
        pass

    @dbus.service.method('org.bluez.Device1')
    def Connect(self):
        print('Connect() chamado, chave', bluez.paired_ok, flush=True)
        if not bluez.paired_ok:
            raise dbus.DBusException('br-connection-key-missing', name='org.bluez.Error.Failed')
        bluez.set_connected(True)

    @dbus.service.method('org.bluez.Device1')
    def Disconnect(self):
        print('Disconnect()', flush=True)
        bluez.set_connected(False)

    @dbus.service.method('org.bluez.Device1')
    def Pair(self):
        print('Pair()', flush=True)
        bluez.paired = bluez.paired_ok = True

    @dbus.service.method(PROPS, in_signature='ssv')
    def Set(self, iface, key, value):
        print('Set', key, value, flush=True)


class Adapter(dbus.service.Object):
    @dbus.service.method('org.bluez.Adapter1', in_signature='a{sv}')
    def SetDiscoveryFilter(self, flt):
        pass

    @dbus.service.method('org.bluez.Adapter1')
    def StartDiscovery(self):
        print('StartDiscovery', flush=True)
        if not os.environ.get('NOFIND'):
            GLib.timeout_add(1500, self.found)

    def found(self):
        bluez.present = bluez.rssi = True
        return False

    @dbus.service.method('org.bluez.Adapter1')
    def StopDiscovery(self):
        bluez.rssi = False
        print('StopDiscovery', flush=True)

    @dbus.service.method('org.bluez.Adapter1', in_signature='o')
    def RemoveDevice(self, path):
        assert bluez.rssi, 'removido sem estar em modo de pareamento'
        print('RemoveDevice', flush=True)
        bluez.present = bluez.rssi = bluez.paired = False
        GLib.timeout_add(1500, self.found)


DBusGMainLoop(set_as_default=True)
bus = dbus.SystemBus()
headset = Headset()
name = dbus.service.BusName('org.bluez', bus)
root, bluez, device = Root(bus, '/'), Bluez(bus, '/org/bluez'), Device(bus, DEV)
adapter = Adapter(bus, '/org/bluez/hci0')
print('pronto', flush=True)
GLib.MainLoop().run()
