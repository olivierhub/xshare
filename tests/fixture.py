"""Fake desktop windows for the isolated Xvfb integration tests."""
import sys
import tkinter as tk

root = tk.Tk(className="Drawing")
root.title("Violet canvas")
root.geometry("800x500+90+90")
canvas = tk.Canvas(root, bg="#6531bb", highlightthickness=0)
canvas.pack(fill="both", expand=True)
canvas.create_text(400, 235, fill="#ffffff", font=("Sans", 40), text="Violet canvas")
canvas.create_text(400, 300, fill="#ddd9ff", font=("Sans", 16), text="Click or type to change the color")
root.bind("<Button-1>", lambda e: canvas.configure(bg="#00bc60"))
root.bind("<KeyPress-a>", lambda e: canvas.configure(bg="#1080f0"))
cover = tk.Toplevel(root, class_="Notes")
cover.title("Coral canvas")
cover.geometry("900x600+55+55")
cover.configure(bg="#dd5353")
tk.Label(cover, text="Coral canvas", fg="white", bg="#dd5353", font=("Sans", 40)).pack(expand=True)
root.after(200, cover.lift)


def command(fd, _):
    line = sys.stdin.readline().strip()
    if line == "resize":
        root.geometry("642x418+50+50")
    elif line == "minimize":
        root.iconify()
    elif line == "restore":
        root.deiconify()
    elif line == "paint":
        canvas.configure(bg="#f1bb13")
    elif line == "cover":
        cover.lift()
        cover.focus_force()
    elif line == "close" or not line:
        root.destroy()


root.tk.createfilehandler(sys.stdin, tk.READABLE, command)
root.mainloop()
