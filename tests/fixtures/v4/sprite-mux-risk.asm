; SPDX-License-Identifier: GPL-3.0-or-later
; Original tiny fixture for Commodore Studio V4B sprite_mux_check risk tests.
; Two hardware sprites; sprite 0 multiplexes Y/pointer between $80 and $81 after
; raster lines 120 and 220 each frame. No third-party code or assets.

* = $0801
        .word $080c
        .word 10
        .byte $9e
        .text " 2064"
        .byte 0
        .word 0
        .word 0

main
        sei
        lda #$3f
        sta $dd02
        lda #$03
        sta $dd00

        lda #$00
        sta $d015
        sta $d017
        sta $d01b
        sta $d01c
        sta $d01d
        sta $d010

        ; Fill sprite data blocks $80, $81 and $82 with solid $ff bytes.
        ldx #62
        lda #$ff
fill_blocks
        sta $2000,x
        sta $2040,x
        sta $2080,x
        dex
        bpl fill_blocks

        lda #$80
        sta $07f8
        lda #$81
        sta $07f9
        lda #$82
        sta $07fa
        lda #100
        sta $d000
        lda #80
        sta $d001
        lda #160
        sta $d002
        lda #120
        sta $d003
        lda #$03
        sta $d015

loop
wait_120
        lda $d012
        cmp #120
        bne wait_120
        lda #120
        sta $d000
        lda #110
        sta $d001
        lda #$81
        sta $07f8

wait_220
        lda $d012
        cmp #220
        bne wait_220
        lda #100
        sta $d000
        lda #80
        sta $d001
        lda #$80
        sta $07f8
        jmp loop
