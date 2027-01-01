; SPDX-License-Identifier: GPL-3.0-or-later
; ORBIT SCOOP - original sample game for commodore-mcp 4.0.2
; Written for this repository; no third-party code or art is included.
; Concept: move the collector with joystick port 2 under falling stars. Catch
; 8 stars to win; miss 3 stars and the run ends. Fire starts/restarts a round.

* = $0801
        .byte $0c,$08,$0a,$00,$9e,$20,$32,$30,$36,$34,$00,$00,$00,$00,$00

; Fixed game-variable scratch map so scenarios can assert stable addresses.
catches = $c000
misses = $c001
game_state = $c002	; 0 = title, 1 = playing, 2 = win, 3 = loss
player_col = $c003
star_index = $c004
star_col = $c005
star_row = $c006
star_tick = $c007
star_ptr = $c008	; two bytes ($c008-$c009)
fire_prev = $c00a

* = $0810
main:
        sei
        lda #0
        sta catches
        sta misses
        sta game_state
        sta star_index
        sta star_tick
        sta fire_prev
        lda #19
        sta player_col
        lda #$00
        sta $d020
        sta $d021
        lda #$0e
        sta $d020	; light blue border, black space background
        jsr clear_screen
        jsr draw_title
        lda #0
        sta game_state

title_loop:
        jsr wait_raster
frame_tick:
        lda game_state
        cmp #1
        beq playing_loop_entry
        ; Title or result screen: consume a fresh fire press only.
        lda $dc00
        and #$10
        beq fire_pressed_wait
        lda #0
        sta fire_prev
        jmp title_loop
fire_pressed_wait:
        lda fire_prev
        bne title_loop
        lda #1
        sta fire_prev
        jsr start_game
        jmp title_loop

playing_loop_entry:
        lda $dc00
        and #$10
        bne playing_fire_released
        lda #1
        sta fire_prev
        jmp playing_input
playing_fire_released:
        lda #0
        sta fire_prev
playing_input:
        jsr handle_player
        jsr tick_star
        jmp title_loop

; Wait for a fixed raster line once per frame (leave it, then arrive again).
wait_raster:
wait_leave:
        lda $d012
        cmp #$80
        beq wait_leave
wait_arrive:
        lda $d012
        cmp #$80
        bne wait_arrive
        rts

; Fill screen with spaces and colour RAM with white.
clear_screen:
        lda #$20
        ldx #0
clr_loop:
        sta $0400,x
        sta $0500,x
        sta $0600,x
        sta $06e8,x
        lda #1
        sta $d800,x
        sta $d900,x
        sta $da00,x
        sta $dae8,x
        lda #$20
        inx
        bne clr_loop
        rts

; Copy a zero-terminated screen-code string: ($fd) -> ($fb).
copy_text:
        ldy #0
copy_text_loop:
        lda ($fd),y
        beq copy_text_done
        sta ($fb),y
        iny
        jmp copy_text_loop
copy_text_done:
        rts

; Draw the title screen strings, with blank lines between the blocks.
draw_title:
        lda #$d6
        sta $fb
        lda #$04
        sta $fc
        lda #<title_text
        sta $fd
        lda #>title_text
        sta $fe
        jsr copy_text

        lda #$25
        sta $fb
        lda #$05
        sta $fc
        lda #<catch_rule_text
        sta $fd
        lda #>catch_rule_text
        sta $fe
        jsr copy_text

        lda #$4c
        sta $fb
        lda #$05
        sta $fc
        lda #<miss_rule_text
        sta $fd
        lda #>miss_rule_text
        sta $fe
        jsr copy_text

        lda #$9c
        sta $fb
        lda #$05
        sta $fc
        lda #<joystick_text
        sta $fd
        lda #>joystick_text
        sta $fe
        jsr copy_text

        lda #$c5
        sta $fb
        lda #$05
        sta $fc
        lda #<fire_text
        sta $fd
        lda #>fire_text
        sta $fe
        jsr copy_text
        rts

; Start a new round: clear, draw HUD/player/starfield and spawn the first star.
start_game:
        lda #$00
        sta $d020
        sta $d021
        lda #$0e
        sta $d020
        jsr clear_screen
        lda #0
        sta catches
        sta misses
        sta star_index
        sta star_tick
        lda #1
        sta fire_prev
        lda #19
        sta player_col
        ldx #19
        lda #$1e
        sta $0770,x
        lda #$03
        sta $db70,x
        jsr draw_hud
        jsr draw_starfield
        jsr spawn_star
        lda #1
        sta game_state
        rts

; Convert A (0..99) to two screen-code digits: X = tens, Y = ones.
to_digits:
        ldx #0
to_digits_loop:
        cmp #10
        bcc to_digits_done
        sec
        sbc #10
        inx
        jmp to_digits_loop
to_digits_done:
        tay
        txa
        clc
        adc #$30
        tax
        tya
        clc
        adc #$30
        tay
        rts

; Draw CATCHES xx/08 and MISSES xx/03 on rows 0 and 1.
draw_hud:
        lda #$00
        sta $fb
        lda #$04
        sta $fc
        lda #<catch_hud_text
        sta $fd
        lda #>catch_hud_text
        sta $fe
        jsr copy_text

        lda #$0a
        sta $fb
        lda #$04
        sta $fc
        lda #<catch_max_text
        sta $fd
        lda #>catch_max_text
        sta $fe
        jsr copy_text

        lda #$28
        sta $fb
        lda #$04
        sta $fc
        lda #<miss_hud_text
        sta $fd
        lda #>miss_hud_text
        sta $fe
        jsr copy_text

        lda #$31
        sta $fb
        lda #$04
        sta $fc
        lda #<miss_max_text
        sta $fd
        lda #>miss_max_text
        sta $fe
        jsr copy_text

        lda catches
        jsr to_digits
        stx $0408
        sty $0409
        lda misses
        jsr to_digits
        stx $042f
        sty $0430
        rts

; Draw sparse static background stars (+) in grey.
draw_starfield:
        ldx #0
starfield_loop:
        lda starfield_points,x
        sta $fb
        lda starfield_points+1,x
        sta $fc
        ldy #0
        lda #$2b
        sta ($fb),y
        lda $fb
        sta $fd
        lda $fc
        clc
        adc #$d4
        sta $fe
        lda #$0c
        sta ($fd),y
        inx
        inx
        cpx #(starfield_points_end - starfield_points)
        bcc starfield_loop
        rts

; Read joystick port 2 and move the collector left/right on row 22.
handle_player:
        lda $dc00
        and #$04
        bne check_right
        ldx player_col
        beq check_right
        lda #$20
        sta $0770,x
        lda #$01
        sta $db70,x
        dex
        stx player_col
        lda #$1e
        sta $0770,x
        lda #$03
        sta $db70,x
check_right:
        lda $dc00
        and #$08
        bne handle_done
        ldx player_col
        cpx #39
        beq handle_done
        lda #$20
        sta $0770,x
        lda #$01
        sta $db70,x
        inx
        stx player_col
        lda #$1e
        sta $0770,x
        lda #$03
        sta $db70,x
handle_done:
        rts

; Erase the star cell and reset its colour.
erase_star:
        lda star_ptr
        sta $fb
        lda star_ptr+1
        sta $fc
        ldy #0
        lda #$20
        sta ($fb),y
        lda star_ptr
        sta $fd
        lda star_ptr+1
        clc
        adc #$d4
        sta $fe
        lda #$01
        sta ($fd),y
        rts

; Advance the star one row every second frame; resolve at row 21.
tick_star:
        inc star_tick
        lda star_tick
        cmp #2
        bcc tick_done
        lda #0
        sta star_tick

        lda star_row
        cmp #21
        beq resolve_star

        jsr erase_star
        lda star_ptr
        clc
        adc #40
        sta star_ptr
        bcc no_carry
        inc star_ptr+1
no_carry:
        inc star_row
        jmp draw_star

resolve_star:
        jsr erase_star
        lda star_col
        cmp player_col
        bne resolve_miss
        inc catches
        jsr draw_hud
        lda catches
        cmp #8
        beq win_round
        jmp resolve_next
resolve_miss:
        inc misses
        jsr draw_hud
        lda misses
        cmp #3
        beq lose_round
resolve_next:
        inc star_index
        lda star_index
        cmp #8
        bcc resolve_spawn
        lda #0
        sta star_index
resolve_spawn:
        jsr spawn_star
tick_done:
        rts

win_round:
        lda #2
        sta game_state
        jmp draw_result
lose_round:
        lda #3
        sta game_state
        jmp draw_result

; Draw the win/loss result screen with final counters and restart hint.
draw_result:
        lda #$00
        sta $d021
        lda game_state
        cmp #2
        bne result_lose_border
        lda #$0d
        jmp result_border
result_lose_border:
        lda #$02
result_border:
        sta $d020
        jsr clear_screen

        lda #$50
        sta $fb
        lda #$05
        sta $fc
        lda game_state
        cmp #2
        bne result_lose_text
        lda #<win_text
        sta $fd
        lda #>win_text
        sta $fe
        jmp result_message
result_lose_text:
        lda #<lose_text
        sta $fd
        lda #>lose_text
        sta $fe
result_message:
        jsr copy_text

        lda #$9d
        sta $fb
        lda #$05
        sta $fc
        lda #<catch_hud_text
        sta $fd
        lda #>catch_hud_text
        sta $fe
        jsr copy_text

        lda #$a7
        sta $fb
        lda #$05
        sta $fc
        lda #<catch_max_text
        sta $fd
        lda #>catch_max_text
        sta $fe
        jsr copy_text

        lda #$ee
        sta $fb
        lda #$05
        sta $fc
        lda #<miss_hud_text
        sta $fd
        lda #>miss_hud_text
        sta $fe
        jsr copy_text

        lda #$f7
        sta $fb
        lda #$05
        sta $fc
        lda #<miss_max_text
        sta $fd
        lda #>miss_max_text
        sta $fe
        jsr copy_text

        lda #$63
        sta $fb
        lda #$06
        sta $fc
        lda #<restart_text
        sta $fd
        lda #>restart_text
        sta $fe
        jsr copy_text

        lda catches
        jsr to_digits
        stx $05a5
        sty $05a6
        lda misses
        jsr to_digits
        stx $05f5
        sty $05f6
        rts

; Spawn the next star at row 4 using the fixed column table.
spawn_star:
        ldx star_index
        lda star_cols,x
        sta star_col
        lda #4
        sta star_row
        lda #$a0
        clc
        adc star_col
        sta star_ptr
        lda #$04
        sta star_ptr+1
        lda #0
        sta star_tick
draw_star:
        lda star_ptr
        sta $fb
        lda star_ptr+1
        sta $fc
        ldy #0
        lda #$2a
        sta ($fb),y
        lda star_ptr
        sta $fd
        lda star_ptr+1
        clc
        adc #$d4
        sta $fe
        lda #$07
        sta ($fd),y
        rts

; Screen-code strings (A=1..Z=26, space=32, digits='0'..'9', '/'=47).
title_text:
        .byte $0f,$12,$02,$09,$14,$20,$13,$03,$0f,$0f,$10,$00 ; ORBIT SCOOP
catch_rule_text:
        .byte $03,$01,$14,$03,$08,$20,$38,$20,$13,$14,$01,$12,$13,$00 ; CATCH 8 STARS
miss_rule_text:
        .byte $33,$20,$0d,$09,$13,$13,$05,$13,$20,$05,$0e,$04,$20,$12,$15,$0e,$00 ; 3 MISSES END RUN
joystick_text:
        .byte $0a,$0f,$19,$13,$14,$09,$03,$0b,$20,$10,$0f,$12,$14,$20,$32,$00 ; JOYSTICK PORT 2
fire_text:
        .byte $06,$09,$12,$05,$20,$14,$0f,$20,$13,$14,$01,$12,$14,$00 ; FIRE TO START
catch_hud_text:
        .byte $03,$01,$14,$03,$08,$05,$13,$20,$00 ; CATCHES
catch_max_text:
        .byte $2f,$30,$38,$00 ; /08
miss_hud_text:
        .byte $0d,$09,$13,$13,$05,$13,$20,$00 ; MISSES
miss_max_text:
        .byte $2f,$30,$33,$00 ; /03
win_text:
        .byte $19,$0f,$15,$20,$17,$09,$0e,$00 ; YOU WIN
lose_text:
        .byte $19,$0f,$15,$20,$0c,$0f,$13,$05,$00 ; YOU LOSE
restart_text:
        .byte $06,$09,$12,$05,$20,$14,$0f,$20,$10,$0c,$01,$19,$20,$01,$07,$01,$09,$0e,$00 ; FIRE TO PLAY AGAIN

; Sparse static starfield points (absolute screen addresses, rows 2..20).
starfield_points:
        .word $0454,$049d,$04a2,$04d4,$0513,$051e,$0556,$0586,$0593
        .word $05d1,$0606,$0615,$064f,$065d,$0695,$06ca,$06d2,$0714
        .word $072e
starfield_points_end:

; Star spawn column table: first star lands on the starting column 19.
star_cols:
        .byte 19,10,29,15,24,8,32,17
