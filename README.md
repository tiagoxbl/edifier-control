# Edifier Control

Extensão do GNOME Shell (46 a 51) para controlar fones Edifier pelos Ajustes rápidos, sem o celular.
Feita para o **W820NB Plus V25**; deve servir a outros modelos com o mesmo canal de controle.

- Controle de ruído: os modos que o próprio fone informar, e o nível do som ambiente
- LDAC do fone: desligado ou 48 kHz, e o codec que o computador está usando de fato
- Equalizador: presets e bandas do ajuste personalizado
- Bateria

<p align="center">
  <img src="docs/fone.png" width="37%" align="middle" alt="Fone Edifier W820NB Plus V25">
  &nbsp;&nbsp;
  <img src="docs/painel.png" width="55%" align="middle" alt="Menu da extensão nos Ajustes rápidos: controle de ruído, LDAC e equalizador">
</p>

Aparece como um bloco nos Ajustes rápidos quando o fone conecta. O clique alterna entre
desligado e o último modo de ruído; a seta abre os controles. O que o fone não responde não é mostrado.

## Instalar

Na pasta do projeto, gere o pacote e instale:

```bash
gnome-extensions pack --force --extra-source=lib --extra-source=icons --extra-source=LICENSE --extra-source=README.md
```

```bash
gnome-extensions install --force edifier-control@local.shell-extension.zip
```

Saia da sessão, entre de novo e ative:

```bash
gnome-extensions enable edifier-control@local
```

## Modelos

Conferido com o diagnóstico de um W820NB Plus V25 (firmware 1.0.5): protocolo V2 com XOR, modos de
ruído do grupo 16, EQ do grupo 55, LDAC por `0x91`/`0x92`. Ao gravar o LDAC por `0x92`, o
fone pode reiniciar e esquecer o computador; a extensão reconecta e, se preciso, refaz o pareamento.
Outros modelos podem precisar de ajuste nos nomes dos presets, que são editáveis nas configurações.

Se algo falhar, use **Copiar diagnóstico** no menu. O texto não inclui o MAC nem o nome do fone.

## Problemas comuns

- **"Não foi possível controlar o fone"**: o app ConneX do celular pode estar ocupando o canal.
- **LDAC ligado, mas o áudio segue em SBC/AAC**: reconecte o fone e escolha o perfil LDAC em
  Configurações → Som.
- **LDAC em 44,1 kHz em vez de 48 kHz**: se você criou `51-ldac-96.conf` em
  `~/.config/wireplumber/wireplumber.conf.d/`, apague o arquivo, rode
  `systemctl --user restart wireplumber` e reconecte o fone.

## Testes

```bash
gjs -m tests/test-protocol.js
```

`tests/fake-bluez.py` simula o BlueZ e o fone num barramento D-Bus privado.

## Créditos

Ícones e visual: [Bluetooth-Battery-Meter](https://github.com/maniacx/Bluetooth-Battery-Meter) (GPL-3.0).
Protocolo: [mEDIFIER](https://github.com/wh201906/mEDIFIER),
[EdifierReverse](https://github.com/HoDZadkiel/EdifierReverse),
[edifier-connect-next](https://github.com/Blackcat-guo/edifier-connect-next),
[edifier-speakers-ble](https://github.com/kralonur/edifier-speakers-ble) e
[BudsLink](https://github.com/maniacx/BudsLink).

Licença GPL-3.0. Projeto independente, sem vínculo com a Edifier.

Foto do fone: divulgação da Edifier; não faz parte da licença GPL.
